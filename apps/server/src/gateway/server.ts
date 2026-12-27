import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import type { Device, Session, SessionContext } from "@ccp/shared-types";
import {
  LIMITS,
  PROTOCOL_VERSION,
  ipcToolRequestSchema,
  makeEnvelope,
  pairingRequestSchema,
  parseClientMessage,
  toolArgsSchemas,
  validateCorrelation,
  type ClientMessage,
  type IpcToolRequest,
  type Operation,
  type ServerMessageOf,
  type ServerMessageType,
  type ToolName,
} from "@ccp/protocol";
import { createLogger, type Logger } from "@ccp/logging";
import type { AuditInput } from "../auth.js";
import {
  generateDeviceCredential,
  generatePairingCode,
  hashPairingCode,
  sha256Hex,
  timingSafeEqualStrings,
} from "../auth.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { MetadataStore } from "../db.js";
import { GatewayError, toOperationError } from "../errors.js";
import { createAccountRoutes } from "./account-routes.js";
import { ConnectionRegistry, type DeviceConnection } from "./registry.js";
import { SessionManager, type SessionTransport } from "../sessions/manager.js";
import type { RunnerFactory } from "../sessions/runner.js";

const HELLO_TIMEOUT_MS = 10_000;
const MAX_PAIRING_BODY_BYTES = 16 * 1024;

export type Gateway = {
  config: ServerConfig;
  store: MetadataStore;
  sessions: SessionManager;
  registry: ConnectionRegistry;
  logger: Logger;
  port: number;
  url: string;
  wsUrl: string;
  ipcSocketPath: string;
  listen(): Promise<void>;
  close(): Promise<void>;
  createPairingCode(ttlSeconds?: number): { code: string; expiresAt: string };
  executeTool(ctx: SessionContext, tool: ToolName, args: Record<string, unknown>): Promise<unknown>;
  revokeDevice(deviceId: string, reason: string): Promise<boolean>;
  runRetention(): ReturnType<SessionManager["runRetention"]>;
};

export type GatewayExtraOptions = {
  logger?: Logger;
  runnerFactory?: RunnerFactory;
};

function parseJsonBody(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new GatewayError("INVALID_JSON", "Request body is not valid JSON", 400);
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        chunks.length = 0;
        req.resume();
        reject(
          new GatewayError("PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`, 413),
        );
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof GatewayError) {
    sendJson(res, err.httpStatus, { ok: false, error: err.toOperationError() });
    return;
  }
  sendJson(res, 500, {
    ok: false,
    error: { code: "INTERNAL_ERROR", message: "Internal server error" },
  });
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

class WindowRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    const now = this.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 10_000) this.sweep(now);
      return true;
    }
    if (entry.count >= this.max) return false;
    entry.count++;
    return true;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.hits) {
      if (entry.resetAt <= now) this.hits.delete(key);
    }
  }
}

const DEFAULT_TOOL_TIMEOUT_PAD_MS = 30_000;

export async function createGateway(
  configOverrides: Partial<ServerConfig> = {},
  extra: GatewayExtraOptions = {},
): Promise<Gateway> {
  const config = loadServerConfig(process.env, configOverrides);
  const logger =
    extra.logger ?? config.logger ?? createLogger({ name: "gateway", level: config.logLevel });

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  if (config.dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
  }

  const store = new MetadataStore(config.dbPath);
  const clock = () => config.clock?.() ?? new Date();
  const nowIso = () => clock().toISOString();
  const startedAt = Date.now();
  const pairingLimiter = new WindowRateLimiter(
    config.rateLimit.pairingMaxPerWindow,
    config.rateLimit.pairingWindowMs,
    () => clock().getTime(),
  );
  const loginLimiter = new WindowRateLimiter(
    config.rateLimit.loginMaxPerWindow ?? 10,
    config.rateLimit.loginWindowMs ?? 300_000,
    () => clock().getTime(),
  );

  function deviceAccountBlocked(device: Device): boolean {
    if (!device.userId) return false;
    const account = store.getAccountById(device.userId);
    return !account || Boolean(account.disabledAt);
  }

  function isDeviceUsable(device: Device): boolean {
    return !device.revokedAt && !deviceAccountBlocked(device);
  }

  function recordAudit(input: AuditInput): void {
    try {
      store.insertAudit(input, nowIso());
    } catch (err) {
      logger.warn("Failed to write audit event", { action: input.action, error: String(err) });
    }
  }

  function closeDeviceConnection(deviceId: string, code: number, reason: string): void {
    const conn = registry.getConnection(deviceId);
    if (!conn) return;
    conn.ready = false;
    try {
      conn.ws.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  async function handleRevokedDevice(deviceId: string, reason: string): Promise<void> {
    registry.rejectPendingForDevice(
      deviceId,
      new GatewayError("DEVICE_REVOKED", "Device has been revoked", 403),
    );
    const conn = registry.getConnection(deviceId);
    if (conn) {
      conn.ready = false;
      registry.send(deviceId, "device.revoked", { reason });
      try {
        conn.ws.close(4003, "Device revoked");
      } catch {
        /* ignore */
      }
    }
    await sessions.stopAllForDevice(deviceId, reason);
  }

  async function revokeDeviceRow(deviceId: string, reason: string): Promise<boolean> {
    const changed = store.revokeDevice(deviceId, nowIso());
    await handleRevokedDevice(deviceId, reason);
    return changed;
  }

  const registry: ConnectionRegistry = new ConnectionRegistry({
    logger: logger.child({ component: "registry" }),
    maxPendingPerDevice: config.limits.maxPendingPerDevice,
    isDeviceUsable(deviceId: string) {
      const device = store.getDevice(deviceId);
      if (!device) return { ok: false, reason: "missing" };
      if (device.revokedAt) return { ok: false, reason: "revoked" };
      if (deviceAccountBlocked(device)) return { ok: false, reason: "account_disabled" };
      return { ok: true };
    },
    onRevokedDetected(deviceId: string) {
      void handleRevokedDevice(deviceId, "Device revoked");
    },
  });

  const transport: SessionTransport = {
    isDeviceReady(deviceId) {
      return registry.isReady(deviceId);
    },
    sendSessionStatus(deviceId, session: Session) {
      registry.send(deviceId, "session.status", { session });
    },
    sendSessionEvent(deviceId, msg) {
      registry.send(deviceId, "session.event", {
        sessionId: msg.sessionId,
        seq: msg.seq,
        event: msg.event,
      });
    },
  };

  const sessions = new SessionManager({
    store,
    config,
    transport,
    logger: logger.child({ component: "sessions" }),
    runnerFactory: extra.runnerFactory,
  });

  const accountRoutes = createAccountRoutes({
    config,
    store,
    logger: logger.child({ component: "accounts" }),
    now: () => clock(),
    recordAudit,
    getClientIp,
    allowLoginAttempt: (ip) => loginLimiter.allow(ip),
    // First-admin setup without a token is only for local operators talking to
    // the gateway directly. Requests relayed by a local reverse proxy carry
    // forwarding headers and must not count as loopback (configure
    // CCP_OWNER_TOKEN when exposing the admin site through Nginx).
    isLoopback: (req) =>
      isLoopbackAddress(req.socket.remoteAddress) &&
      req.headers["x-forwarded-for"] === undefined &&
      req.headers["x-real-ip"] === undefined &&
      req.headers.forwarded === undefined,
    isDeviceConnected: (deviceId) => registry.isReady(deviceId),
    revokeDevice: (deviceId, reason) => revokeDeviceRow(deviceId, reason),
  });

  // ----- HTTP -----------------------------------------------------------------

  const httpServer = http.createServer((req, res) => {
    void routeHttp(req, res).catch((err) => {
      if (!(err instanceof GatewayError)) {
        logger.error("Unhandled HTTP error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      sendError(res, err);
    });
  });

  function getClientIp(req: IncomingMessage): string {
    if (config.trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const first = Array.isArray(xff) ? xff[0] : xff;
      if (first) return first.split(",")[0]!.trim();
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  function requireOwner(req: IncomingMessage): void {
    if (!config.ownerToken) {
      throw new GatewayError(
        "ADMIN_DISABLED",
        "Admin API is disabled (CCP_OWNER_TOKEN not configured)",
        503,
      );
    }
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      throw new GatewayError("UNAUTHORIZED", "Owner authentication required", 401);
    }
    const token = header.slice("Bearer ".length).trim();
    if (!token || !timingSafeEqualStrings(token, config.ownerToken)) {
      throw new GatewayError("UNAUTHORIZED", "Owner authentication required", 401);
    }
  }

  function requireOwnerOrLoopback(req: IncomingMessage): void {
    if (isLoopbackAddress(req.socket.remoteAddress)) return;
    requireOwner(req);
  }

  async function routeHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/health") {
      requireOwnerOrLoopback(req);
      const devices = store.listDevices();
      const allSessions = store.listAllSessions();
      const active = allSessions.filter((s) =>
        ["creating", "waiting_for_agent", "running", "idle", "stopping"].includes(s.state),
      ).length;
      sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        devices: {
          total: devices.length,
          connected: registry.connectedCount(),
        },
        sessions: { total: allSessions.length, active },
        pendingRequests: registry.pendingCount(),
        memoryRss: process.memoryUsage().rss,
        time: nowIso(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/pair") {
      const ip = getClientIp(req);
      if (!pairingLimiter.allow(ip)) {
        recordAudit({
          actorType: "system",
          actorId: "gateway",
          action: "pairing.attempt",
          resourceType: "pairing",
          resourceId: ip,
          outcome: "denied",
          details: { reason: "rate_limited" },
        });
        throw new GatewayError("RATE_LIMITED", "Too many pairing attempts; try again later", 429);
      }
      const raw = await readBody(req, MAX_PAIRING_BODY_BYTES);
      const parsed = pairingRequestSchema.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError("INVALID_REQUEST", "Invalid pairing request", 400);
      }
      const body = parsed.data;
      const now = nowIso();
      const consumed = store.consumePairingCode(hashPairingCode(body.code), now);
      if (!consumed) {
        recordAudit({
          actorType: "system",
          actorId: "gateway",
          action: "pairing.consume",
          resourceType: "pairing",
          resourceId: "invalid-code",
          outcome: "denied",
          details: { reason: "invalid_expired_or_used" },
        });
        throw new GatewayError(
          "INVALID_PAIRING_CODE",
          "Pairing code is invalid, expired, or already used",
          401,
        );
      }
      const deviceId = crypto.randomUUID();
      const credential = generateDeviceCredential();
      store.createDevice({
        id: deviceId,
        displayName: body.displayName,
        platform: body.platform,
        createdAt: now,
        credentialHash: sha256Hex(credential),
        agentVersion: body.agentVersion,
      });
      recordAudit({
        actorType: "device",
        actorId: deviceId,
        action: "pairing.consume",
        resourceType: "device",
        resourceId: deviceId,
        outcome: "allowed",
        details: { platform: body.platform, displayName: body.displayName },
      });
      sendJson(res, 201, { deviceId, credential, serverTime: now });
      return;
    }

    if (await accountRoutes.handle(req, res, url, method)) {
      return;
    }

    if (pathname.startsWith("/api/admin/")) {
      requireOwner(req);

      if (method === "POST" && pathname === "/api/admin/pairing-codes") {
        let ttlMs = config.pairingTtlMs;
        if (Number(req.headers["content-length"] ?? 0) > 0) {
          const raw = await readBody(req, 4096);
          if (raw.length > 0) {
            const schema = z
              .object({ ttlSeconds: z.number().int().min(10).max(600).optional() })
              .strict();
            const parsed = schema.safeParse(parseJsonBody(raw));
            if (!parsed.success)
              throw new GatewayError("INVALID_REQUEST", "Invalid pairing code request", 400);
            if (parsed.data.ttlSeconds !== undefined) ttlMs = parsed.data.ttlSeconds * 1000;
          }
        } else {
          req.resume();
        }
        const code = generatePairingCode();
        const nowMs = clock().getTime();
        const expiresAt = new Date(nowMs + ttlMs).toISOString();
        store.createPairingCode(
          hashPairingCode(code),
          new Date(nowMs).toISOString(),
          expiresAt,
          "owner",
        );
        recordAudit({
          actorType: "owner",
          actorId: "owner",
          action: "pairing_code.create",
          resourceType: "pairing_code",
          resourceId: "new",
          outcome: "allowed",
          details: { expiresAt },
        });
        sendJson(res, 201, { code, expiresAt });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/devices") {
        const devices = store.listDevices().map((d) => ({
          id: d.id,
          displayName: d.displayName,
          platform: d.platform,
          createdAt: d.createdAt,
          lastSeenAt: d.lastSeenAt,
          revokedAt: d.revokedAt,
          agentVersion: d.agentVersion ?? null,
          userId: d.userId ?? null,
          username: d.userId ? (store.getAccountById(d.userId)?.username ?? null) : null,
          connected: registry.isReady(d.id),
        }));
        sendJson(res, 200, { devices });
        return;
      }

      const revokeMatch = /^\/api\/admin\/devices\/([^/]+)\/revoke$/.exec(pathname);
      if (method === "POST" && revokeMatch) {
        const deviceId = decodeURIComponent(revokeMatch[1]!);
        const device = store.getDevice(deviceId);
        if (!device) throw new GatewayError("DEVICE_NOT_FOUND", "Device not found", 404);
        const changed = store.revokeDevice(deviceId, nowIso());
        await handleRevokedDevice(deviceId, "Revoked by owner");
        recordAudit({
          actorType: "owner",
          actorId: "owner",
          action: "device.revoke",
          resourceType: "device",
          resourceId: deviceId,
          outcome: "allowed",
          details: { alreadyRevoked: !changed },
        });
        sendJson(res, 200, { revoked: true, alreadyRevoked: !changed, deviceId });
        return;
      }

      const rotateMatch = /^\/api\/admin\/devices\/([^/]+)\/rotate-credential$/.exec(pathname);
      if (method === "POST" && rotateMatch) {
        const deviceId = decodeURIComponent(rotateMatch[1]!);
        const device = store.getDevice(deviceId);
        if (!device) throw new GatewayError("DEVICE_NOT_FOUND", "Device not found", 404);
        if (device.revokedAt)
          throw new GatewayError("DEVICE_REVOKED", "Cannot rotate a revoked device", 409);
        const credential = generateDeviceCredential();
        store.updateDeviceCredentialHash(deviceId, sha256Hex(credential));
        registry.rejectPendingForDevice(
          deviceId,
          new GatewayError("CREDENTIAL_ROTATED", "Device credential was rotated", 401),
        );
        closeDeviceConnection(deviceId, 4004, "Credential rotated");
        recordAudit({
          actorType: "owner",
          actorId: "owner",
          action: "device.rotate_credential",
          resourceType: "device",
          resourceId: deviceId,
          outcome: "allowed",
          details: {},
        });
        sendJson(res, 200, { deviceId, credential, rotatedAt: nowIso() });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/sessions") {
        sendJson(res, 200, { sessions: store.listAllSessions() });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/audit") {
        const limitRaw = Number(url.searchParams.get("limit") ?? "200");
        const limit = Number.isFinite(limitRaw)
          ? Math.max(1, Math.min(5000, Math.floor(limitRaw)))
          : 200;
        sendJson(res, 200, { events: store.listAudit(limit) });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/retention/run") {
        req.resume();
        sendJson(res, 200, { ok: true, result: sessions.runRetention() });
        return;
      }
    }

    throw new GatewayError("NOT_FOUND", "Not found", 404);
  }

  // ----- WebSocket --------------------------------------------------------------

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.limits.maxMessageBytes,
    perMessageDeflate: false,
  });

  httpServer.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const authHeader = req.headers.authorization;
    const deviceId = req.headers["x-device-id"];
    const token =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : "";
    if (!token || typeof deviceId !== "string" || !deviceId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const device = store.getDevice(deviceId);
    if (
      !device ||
      !isDeviceUsable(device) ||
      !timingSafeEqualStrings(sha256Hex(token), device.credentialHash)
    ) {
      recordAudit({
        actorType: "device",
        actorId: deviceId.slice(0, 64),
        action: "device.connect",
        resourceType: "device",
        resourceId: deviceId.slice(0, 64),
        outcome: "denied",
        details: {
          reason:
            device && device.revokedAt
              ? "revoked"
              : device && deviceAccountBlocked(device)
                ? "account_disabled"
                : "invalid_credentials",
        },
      });
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      attachConnection(device, ws, req);
    });
  });

  function sendServer<K extends ServerMessageType>(
    conn: DeviceConnection,
    type: K,
    payload: ServerMessageOf<K>["payload"],
    correlationId?: string,
  ): void {
    if (conn.ws.readyState !== 1) return;
    try {
      const envelope = makeEnvelope(type, payload, correlationId ? { correlationId } : {});
      conn.ws.send(JSON.stringify(envelope));
    } catch (err) {
      logger.warn("Failed to send server message", {
        deviceId: conn.deviceId,
        type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function attachConnection(device: Device, ws: WebSocket, req: IncomingMessage): void {
    const now = Date.now();
    const conn: DeviceConnection = {
      deviceId: device.id,
      displayName: device.displayName,
      platform: device.platform,
      ws,
      helloDone: false,
      ready: false,
      connectedAt: now,
      lastHeartbeatAt: now,
      missedHeartbeats: 0,
      remoteAddress: req.socket.remoteAddress ?? "unknown",
      helloTimeout: null,
    };
    registry.addConnection(conn);
    store.updateDeviceLastSeen(device.id, nowIso());
    recordAudit({
      actorType: "device",
      actorId: device.id,
      action: "device.connect",
      resourceType: "device",
      resourceId: device.id,
      outcome: "allowed",
      details: { remoteAddress: conn.remoteAddress },
    });
    conn.helloTimeout = setTimeout(() => {
      if (!conn.helloDone) {
        try {
          ws.close(4002, "device.hello required");
        } catch {
          /* ignore */
        }
      }
    }, HELLO_TIMEOUT_MS);
    conn.helloTimeout.unref?.();

    ws.on("message", (data, isBinary) => {
      void handleClientMessage(conn, data, isBinary).catch((err) => {
        logger.error("Unhandled WebSocket message error", {
          deviceId: conn.deviceId,
          error: err instanceof Error ? err.message : String(err),
        });
        sendServer(conn, "server.error", {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
        });
      });
    });

    ws.on("close", (code) => {
      const removed = registry.removeConnection(conn.deviceId, conn);
      if (removed) {
        registry.rejectPendingForDevice(
          conn.deviceId,
          new GatewayError("DEVICE_DISCONNECTED", "The local agent disconnected", 503),
        );
        recordAudit({
          actorType: "device",
          actorId: conn.deviceId,
          action: "device.disconnect",
          resourceType: "device",
          resourceId: conn.deviceId,
          outcome: "allowed",
          details: { code },
        });
      }
    });
    ws.on("error", (err) => {
      logger.warn("WebSocket error", { deviceId: conn.deviceId, error: err.message });
    });
  }

  async function runControl<T>(
    conn: DeviceConnection,
    correlationId: string,
    fn: () => Promise<T> | T,
  ): Promise<void> {
    try {
      const result = await fn();
      sendServer(conn, "control.response", { ok: true, result }, correlationId);
    } catch (err) {
      if (!(err instanceof GatewayError)) {
        logger.error("Control request failed", {
          deviceId: conn.deviceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      sendServer(
        conn,
        "control.response",
        { ok: false, error: toOperationError(err) },
        correlationId,
      );
    }
  }

  async function handleClientMessage(
    conn: DeviceConnection,
    data: RawData,
    isBinary: boolean,
  ): Promise<void> {
    if (isBinary) {
      sendServer(conn, "server.error", {
        code: "INVALID_MESSAGE",
        message: "Binary messages are not supported",
      });
      return;
    }
    const raw = rawDataToBuffer(data);
    const parsed = parseClientMessage(raw, config.limits.maxMessageBytes);
    if (!parsed.ok) {
      sendServer(conn, "server.error", { code: parsed.error.code, message: parsed.error.message });
      if (parsed.error.code === "TOO_LARGE") conn.ws.close(1009, "Message too large");
      return;
    }
    const msg: ClientMessage = parsed.value;
    const correlationError = validateCorrelation(msg);
    if (correlationError) {
      sendServer(conn, "server.error", { code: "INVALID_MESSAGE", message: correlationError });
      return;
    }

    const freshDevice = store.getDevice(conn.deviceId);
    if (!freshDevice || !isDeviceUsable(freshDevice)) {
      sendServer(conn, "device.revoked", {
        reason:
          freshDevice && deviceAccountBlocked(freshDevice) ? "Account disabled" : "Device revoked",
      });
      await handleRevokedDevice(conn.deviceId, "Device revoked");
      return;
    }

    if (!conn.helloDone) {
      if (msg.type !== "device.hello") {
        conn.ws.close(4002, "device.hello required");
        return;
      }
      if (msg.payload.deviceId !== conn.deviceId) {
        recordAudit({
          actorType: "device",
          actorId: conn.deviceId,
          action: "device.hello",
          resourceType: "device",
          resourceId: conn.deviceId,
          outcome: "denied",
          details: { reason: "identity_mismatch" },
        });
        conn.ws.close(4003, "Identity mismatch");
        return;
      }
      if (msg.payload.platform !== conn.platform) {
        sendServer(conn, "server.error", {
          code: "PLATFORM_MISMATCH",
          message: "Platform does not match pairing record",
        });
        conn.ws.close(4003, "Platform mismatch");
        return;
      }
      conn.helloDone = true;
      conn.ready = true;
      conn.lastHeartbeatAt = Date.now();
      if (conn.helloTimeout) clearTimeout(conn.helloTimeout);
      store.updateDeviceHello(conn.deviceId, msg.payload.agentVersion, nowIso());
      sendServer(conn, "server.welcome", {
        deviceId: conn.deviceId,
        serverTime: nowIso(),
        heartbeatIntervalMs: config.heartbeatIntervalMs,
        missedHeartbeatThreshold: config.missedHeartbeatThreshold,
        protocolVersion: PROTOCOL_VERSION,
        deviceName: conn.displayName,
      });
      recordAudit({
        actorType: "device",
        actorId: conn.deviceId,
        action: "device.hello",
        resourceType: "device",
        resourceId: conn.deviceId,
        outcome: "allowed",
        details: { agentVersion: msg.payload.agentVersion },
      });
      void sessions.onDeviceConnected(conn.deviceId).catch((err) => {
        logger.error("Failed to start waiting sessions", {
          deviceId: conn.deviceId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }

    switch (msg.type) {
      case "device.hello": {
        sendServer(conn, "server.error", {
          code: "ALREADY_HELLO",
          message: "device.hello was already processed",
        });
        return;
      }
      case "device.heartbeat": {
        conn.lastHeartbeatAt = Date.now();
        conn.missedHeartbeats = 0;
        store.updateDeviceLastSeen(conn.deviceId, nowIso());
        return;
      }
      case "workspace.register": {
        const p = msg.payload;
        let existing = store.getWorkspace(p.workspaceId);
        let transferred = false;
        if (existing && existing.deviceId !== conn.deviceId) {
          const previousOwner = store.getDevice(existing.deviceId);
          const sameAccount = Boolean(
            freshDevice.userId && previousOwner?.userId === freshDevice.userId,
          );
          if (!sameAccount) {
            recordAudit({
              actorType: "device",
              actorId: conn.deviceId,
              action: "workspace.register",
              resourceType: "workspace",
              resourceId: p.workspaceId,
              outcome: "denied",
              details: { reason: "owned_by_other_device" },
            });
            sendServer(conn, "server.error", {
              code: "WORKSPACE_CONFLICT",
              message: "Workspace ID belongs to another device",
            });
            return;
          }
          // The same account signed in on a fresh device identity (for example
          // after signing out and back in): carry the registration over.
          store.transferWorkspace(existing.id, existing.deviceId, conn.deviceId, nowIso());
          existing = store.getWorkspace(p.workspaceId);
          transferred = true;
        }
        const now = nowIso();
        store.registerWorkspace({
          id: p.workspaceId,
          deviceId: conn.deviceId,
          displayName: p.displayName,
          canonicalLocalPath: p.canonicalLocalPath,
          createdAt: existing?.createdAt ?? now,
          lastSeenAt: now,
          enabled: true,
        });
        recordAudit({
          actorType: "device",
          actorId: conn.deviceId,
          action: "workspace.register",
          resourceType: "workspace",
          resourceId: p.workspaceId,
          outcome: "allowed",
          details: { displayName: p.displayName, ...(transferred ? { transferred: true } : {}) },
        });
        sendServer(conn, "workspace.registered", { workspaceId: p.workspaceId, enabled: true });
        return;
      }
      case "workspace.unregister": {
        const existing = store.getWorkspace(msg.payload.workspaceId);
        if (!existing || existing.deviceId !== conn.deviceId) {
          sendServer(conn, "server.error", {
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not registered for this device",
          });
          return;
        }
        store.setWorkspaceEnabled(existing.id, false, nowIso());
        registry.cancelPendingForWorkspace(
          conn.deviceId,
          existing.id,
          new GatewayError("WORKSPACE_DISABLED", "Workspace was disabled", 409),
        );
        recordAudit({
          actorType: "device",
          actorId: conn.deviceId,
          action: "workspace.unregister",
          resourceType: "workspace",
          resourceId: existing.id,
          outcome: "allowed",
          details: {},
        });
        sendServer(conn, "workspace.registered", { workspaceId: existing.id, enabled: false });
        return;
      }
      case "agent.response": {
        const matched = registry.handleResponse(
          msg.correlationId!,
          msg.payload.ok,
          msg.payload.result,
          msg.payload.error,
        );
        if (!matched) {
          logger.debug("Dropped late or unknown agent response", {
            deviceId: conn.deviceId,
            correlationId: msg.correlationId,
          });
        }
        return;
      }
      case "agent.operationProgress": {
        logger.debug("agent.operationProgress", {
          deviceId: conn.deviceId,
          requestId: msg.payload.requestId,
          phase: msg.payload.phase,
        });
        return;
      }
      case "agent.error": {
        if (msg.correlationId) {
          registry.handleResponse(msg.correlationId, false, undefined, {
            code: msg.payload.code,
            message: msg.payload.message,
          });
        } else {
          logger.warn("agent.error", { deviceId: conn.deviceId, code: msg.payload.code });
        }
        return;
      }
      case "session.create": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.createSession(conn.deviceId, msg.payload.workspaceId, msg.payload.title),
        );
        return;
      }
      case "session.list": {
        await runControl(conn, msg.correlationId!, () => sessions.listSessions(conn.deviceId));
        return;
      }
      case "session.resume": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.resume(msg.payload.sessionId, conn.deviceId),
        );
        return;
      }
      case "session.stop": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.stop(msg.payload.sessionId, conn.deviceId),
        );
        return;
      }
      case "session.prompt": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.prompt(msg.payload.sessionId, conn.deviceId, msg.payload.text),
        );
        return;
      }
      case "session.history": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.history(msg.payload.sessionId, conn.deviceId, msg.payload.limit),
        );
        return;
      }
      case "session.logs": {
        await runControl(conn, msg.correlationId!, () =>
          sessions.logs(msg.payload.sessionId, conn.deviceId, msg.payload.maxBytes),
        );
        return;
      }
    }
  }

  // ----- Watchdog -------------------------------------------------------------

  const watchdog = setInterval(
    () => {
      const now = Date.now();
      for (const conn of registry.listConnections()) {
        const fresh = store.getDevice(conn.deviceId);
        if (!fresh || fresh.revokedAt) {
          void handleRevokedDevice(conn.deviceId, "Device revoked");
          continue;
        }
        if (!conn.helloDone) continue;
        if (
          now - conn.lastHeartbeatAt >
          config.heartbeatIntervalMs * config.missedHeartbeatThreshold
        ) {
          logger.info("Closing unresponsive device connection", { deviceId: conn.deviceId });
          conn.ready = false;
          try {
            conn.ws.close(4000, "Heartbeat timeout");
          } catch {
            /* ignore */
          }
        }
      }
    },
    Math.max(50, config.heartbeatIntervalMs),
  );
  watchdog.unref?.();

  // ----- Private IPC for the MCP bridge ---------------------------------------

  const ipcServer = http.createServer((req, res) => {
    void routeIpc(req, res).catch((err) => {
      logger.error("Unhandled IPC error", {
        error: err instanceof Error ? err.message : String(err),
      });
      sendError(res, err);
    });
  });

  async function routeIpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "POST" || url.pathname !== "/ipc/tool") {
      throw new GatewayError("NOT_FOUND", "Not found", 404);
    }
    const sessionId = req.headers["x-session-id"];
    const token = req.headers["x-bridge-token"];
    const ctx =
      typeof sessionId === "string" && typeof token === "string"
        ? sessions.authenticateBridge(sessionId, token)
        : null;
    if (!ctx) {
      recordAudit({
        actorType: "system",
        actorId: "mcp-bridge",
        action: "mcp.bridge_auth",
        resourceType: "session",
        resourceId: typeof sessionId === "string" ? sessionId.slice(0, 64) : "unknown",
        outcome: "denied",
        details: {},
      });
      throw new GatewayError("BRIDGE_UNAUTHORIZED", "Bridge authentication failed", 401);
    }
    const raw = await readBody(req, config.limits.bodyBytes);
    const parsedReq = ipcToolRequestSchema.safeParse(parseJsonBody(raw));
    if (!parsedReq.success) {
      throw new GatewayError("INVALID_REQUEST", "Invalid tool request", 400);
    }
    const body: IpcToolRequest = parsedReq.data;
    try {
      const result = await executeTool(ctx, body.tool, body.arguments);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendError(res, err);
    }
  }

  // ----- MCP tool execution ---------------------------------------------------

  async function executeTool(
    ctx: SessionContext,
    tool: ToolName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const auditBase = {
      actorType: "device" as const,
      actorId: ctx.deviceId,
      action: `mcp.tool.${tool}`,
      resourceType: "session",
      resourceId: ctx.sessionId,
    };

    if (!ctx.allowedTools.has(tool)) {
      recordAudit({
        ...auditBase,
        outcome: "denied",
        details: { tool, reason: "tool_not_allowed", workspaceId: ctx.workspaceId },
      });
      throw new GatewayError(
        "TOOL_NOT_ALLOWED",
        `Tool ${tool} is not allowed for this session`,
        403,
      );
    }

    const argSchema = toolArgsSchemas[tool];
    const parsedArgs = argSchema.safeParse(args);
    if (!parsedArgs.success) {
      recordAudit({
        ...auditBase,
        outcome: "denied",
        details: { tool, reason: "invalid_arguments", workspaceId: ctx.workspaceId },
      });
      throw new GatewayError("INVALID_ARGUMENTS", `Invalid arguments for ${tool}`, 400);
    }

    const session = store.getSession(ctx.sessionId);
    if (!session || session.deviceId !== ctx.deviceId || session.workspaceId !== ctx.workspaceId) {
      recordAudit({
        ...auditBase,
        outcome: "denied",
        details: { tool, reason: "session_context_mismatch" },
      });
      throw new GatewayError("SESSION_CONTEXT_MISMATCH", "Session context is not valid", 403);
    }

    const workspace = store.getWorkspace(ctx.workspaceId);
    if (!workspace || workspace.deviceId !== ctx.deviceId || !workspace.enabled) {
      recordAudit({
        ...auditBase,
        outcome: "denied",
        details: { tool, reason: "workspace_unavailable", workspaceId: ctx.workspaceId },
      });
      throw new GatewayError("WORKSPACE_UNAVAILABLE", "Workspace is not available", 409);
    }

    // Build the operation from server-side context only. workspaceId never comes
    // from model-provided arguments.
    let operation: Operation;
    switch (tool) {
      case "workspace_info":
        operation = { op: "workspace.info", workspaceId: ctx.workspaceId };
        break;
      case "workspace_list_files": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.workspace_list_files>;
        operation = {
          op: "workspace.listFiles",
          workspaceId: ctx.workspaceId,
          ...(a.path !== undefined ? { path: a.path } : {}),
          ...(a.maxDepth !== undefined ? { maxDepth: a.maxDepth } : {}),
          ...(a.maxResults !== undefined ? { maxResults: a.maxResults } : {}),
        };
        break;
      }
      case "file_read": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.file_read>;
        operation = { op: "file.read", workspaceId: ctx.workspaceId, path: a.path };
        break;
      }
      case "file_search": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.file_search>;
        operation = {
          op: "file.search",
          workspaceId: ctx.workspaceId,
          query: a.query,
          ...(a.regex !== undefined ? { regex: a.regex } : {}),
          ...(a.include !== undefined ? { include: a.include } : {}),
          ...(a.exclude !== undefined ? { exclude: a.exclude } : {}),
          ...(a.maxResults !== undefined ? { maxResults: a.maxResults } : {}),
        };
        break;
      }
      case "git_status":
        operation = { op: "git.status", workspaceId: ctx.workspaceId };
        break;
      case "git_diff": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.git_diff>;
        operation = {
          op: "git.diff",
          workspaceId: ctx.workspaceId,
          ...(a.path !== undefined ? { path: a.path } : {}),
          ...(a.staged !== undefined ? { staged: a.staged } : {}),
        };
        break;
      }
      case "file_propose_patch": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.file_propose_patch>;
        operation = {
          op: "file.proposePatch",
          workspaceId: ctx.workspaceId,
          path: a.path,
          expectedHash: a.expectedHash,
          edits: a.edits,
        };
        break;
      }
      case "file_apply_patch": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.file_apply_patch>;
        operation = {
          op: "file.applyPatch",
          workspaceId: ctx.workspaceId,
          proposalId: a.proposalId,
        };
        break;
      }
      case "task_run_approved": {
        const a = parsedArgs.data as z.infer<typeof toolArgsSchemas.task_run_approved>;
        operation = {
          op: "task.run",
          workspaceId: ctx.workspaceId,
          taskId: a.taskId,
          ...(a.args !== undefined ? { args: a.args } : {}),
        };
        break;
      }
    }

    const timeoutMs =
      tool === "task_run_approved"
        ? config.limits.approvalTimeoutMs + config.limits.taskRunMaxMs
        : tool === "file_apply_patch"
          ? config.limits.approvalTimeoutMs + DEFAULT_TOOL_TIMEOUT_PAD_MS
          : tool === "file_search"
            ? config.limits.defaultRequestTimeoutMs * 2
            : config.limits.defaultRequestTimeoutMs;

    const started = Date.now();
    try {
      const result = await registry.requestDevice(ctx.deviceId, operation, timeoutMs, {
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
      });
      recordAudit({
        ...auditBase,
        outcome: "allowed",
        details: { tool, workspaceId: ctx.workspaceId, durationMs: Date.now() - started },
      });
      return result;
    } catch (err) {
      const opErr = toOperationError(err);
      recordAudit({
        ...auditBase,
        outcome:
          opErr.code === "TOOL_NOT_ALLOWED" || opErr.code === "DEVICE_REVOKED"
            ? "denied"
            : "failed",
        details: {
          tool,
          workspaceId: ctx.workspaceId,
          durationMs: Date.now() - started,
          errorCode: opErr.code,
        },
      });
      throw err;
    }
  }

  // ----- Lifecycle -------------------------------------------------------------

  let port = config.port;
  let listening = false;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;

  async function listen(): Promise<void> {
    if (listening) return;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      httpServer.once("error", onError);
      httpServer.listen(config.port, config.host, () => {
        httpServer.off("error", onError);
        resolve();
      });
    });
    const addr = httpServer.address() as AddressInfo | null;
    port = addr?.port ?? config.port;

    // IPC socket (private local channel for MCP bridges).
    if (process.platform !== "win32" && !config.ipcSocketPath.startsWith("\\\\.\\pipe\\")) {
      fs.mkdirSync(path.dirname(config.ipcSocketPath), { recursive: true, mode: 0o700 });
      try {
        fs.unlinkSync(config.ipcSocketPath);
      } catch {
        /* not present */
      }
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      ipcServer.once("error", onError);
      ipcServer.listen(config.ipcSocketPath, () => {
        ipcServer.off("error", onError);
        resolve();
      });
    });
    if (process.platform !== "win32" && !config.ipcSocketPath.startsWith("\\\\.\\pipe\\")) {
      try {
        fs.chmodSync(config.ipcSocketPath, 0o600);
      } catch (err) {
        logger.warn("Failed to chmod IPC socket", { error: String(err) });
      }
    }

    listening = true;
    try {
      sessions.runRetention();
    } catch (err) {
      logger.warn("Initial retention sweep failed", { error: String(err) });
    }
    retentionTimer = setInterval(() => {
      try {
        sessions.runRetention();
      } catch (err) {
        logger.warn("Retention sweep failed", { error: String(err) });
      }
    }, config.retention.sweepIntervalMs);
    retentionTimer.unref?.();
    logger.info("Gateway listening", {
      host: config.host,
      port,
      ipcSocket: config.ipcSocketPath,
    });
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    listening = false;
    clearInterval(watchdog);
    if (retentionTimer) clearInterval(retentionTimer);
    for (const conn of registry.listConnections()) {
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    await sessions.shutdown().catch(() => {});
    await new Promise<void>((resolve) => {
      try {
        ipcServer.close(() => resolve());
      } catch {
        resolve();
      }
      ipcServer.closeAllConnections?.();
    });
    if (process.platform !== "win32" && !config.ipcSocketPath.startsWith("\\\\.\\pipe\\")) {
      try {
        fs.unlinkSync(config.ipcSocketPath);
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => {
      try {
        httpServer.close(() => resolve());
      } catch {
        resolve();
      }
      httpServer.closeAllConnections?.();
    });
    wss.close();
    try {
      store.close();
    } catch {
      /* ignore */
    }
  }

  const hostForUrl = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;

  const gateway: Gateway = {
    config,
    store,
    sessions,
    registry,
    logger,
    get port() {
      return port;
    },
    get url() {
      return `http://${hostForUrl}:${port}`;
    },
    get wsUrl() {
      return `ws://${hostForUrl}:${port}/ws`;
    },
    ipcSocketPath: config.ipcSocketPath,
    listen,
    close,
    createPairingCode(ttlSeconds?: number) {
      const ttlMs = ttlSeconds !== undefined ? ttlSeconds * 1000 : config.pairingTtlMs;
      const code = generatePairingCode();
      const nowMs = clock().getTime();
      const expiresAt = new Date(nowMs + ttlMs).toISOString();
      store.createPairingCode(
        hashPairingCode(code),
        new Date(nowMs).toISOString(),
        expiresAt,
        "owner",
      );
      recordAudit({
        actorType: "owner",
        actorId: "owner",
        action: "pairing_code.create",
        resourceType: "pairing_code",
        resourceId: "new",
        outcome: "allowed",
        details: { expiresAt },
      });
      return { code, expiresAt };
    },
    executeTool,
    async revokeDevice(deviceId: string, reason: string) {
      const device = store.getDevice(deviceId);
      if (!device) return false;
      await revokeDeviceRow(deviceId, reason);
      return true;
    },
    runRetention() {
      return sessions.runRetention();
    },
  };

  return gateway;
}

export { LIMITS };
