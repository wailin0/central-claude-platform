import crypto from "node:crypto";
import os from "node:os";
import { WebSocket, type RawData } from "ws";
import type { OperationError, Platform } from "@ccp/shared-types";
import {
  LIMITS,
  PROTOCOL_VERSION,
  makeEnvelope,
  parseServerMessage,
  type Operation,
  type ServerMessage,
} from "@ccp/protocol";
import type { Logger } from "@ccp/logging";
import type { AgentConfig } from "./config.js";
import { AGENT_VERSION, websocketUrlFor } from "./config.js";
import { AgentError, toOperationError } from "./errors.js";

export type ConnectionState =
  | "unpaired"
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting"
  | "revoked";

export type ConnectionStatus = {
  state: ConnectionState;
  attempt: number;
  lastError: string | null;
  connectedAt: string | null;
};

export type WorkspaceRegistration = {
  workspaceId: string;
  displayName: string;
  canonicalLocalPath: string;
};

export type ControlRequestType =
  | "session.create"
  | "session.list"
  | "session.resume"
  | "session.stop"
  | "session.prompt"
  | "session.history"
  | "session.logs";

export type ConnectionOptions = {
  config: AgentConfig;
  logger: Logger;
  getServerUrl(): string | null;
  getDeviceId(): string | null;
  getCredential(deviceId: string): Promise<string | null>;
  onCredentialRevoked(): Promise<void>;
  getWorkspacesForRegistration(): WorkspaceRegistration[];
  executeOperation(
    operation: Operation,
    signal: AbortSignal,
    progress: (phase: string, message?: string) => void,
  ): Promise<unknown>;
  onStateChange(status: ConnectionStatus): void;
  onSessionMessage(msg: ServerMessage): void;
};

type CachedResponse = {
  ok: boolean;
  result?: unknown;
  error?: OperationError;
  cachedAt: number;
};

type PendingControl = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const HELLO_TIMEOUT_MS = 10_000;
const REGISTER_ACK_TIMEOUT_MS = 10_000;
const MAX_RECENT_RESPONSES = 100;
const RECENT_RESPONSE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_RESULT_CHARS = 64 * 1024;

function rawToText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export class AgentConnection {
  private ws: WebSocket | null = null;
  private generation = 0;
  private manualStop = true;
  private revoked = false;
  private attempt = 0;
  private status: ConnectionStatus = {
    state: "disconnected",
    attempt: 0,
    lastError: null,
    connectedAt: null,
  };
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private helloTimeout: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingControl = new Map<string, PendingControl>();
  private readonly pendingRegistrations = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly activeOps = new Map<
    string,
    { controller: AbortController; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly recentResponses = new Map<string, CachedResponse>();

  constructor(private readonly opts: ConnectionOptions) {}

  getStatus(): ConnectionStatus {
    return { ...this.status };
  }

  private setState(state: ConnectionState, patch: Partial<ConnectionStatus> = {}): void {
    this.status = { ...this.status, ...patch, state };
    try {
      this.opts.onStateChange({ ...this.status });
    } catch {
      /* ignore listener errors */
    }
  }

  start(): void {
    this.manualStop = false;
    this.attempt = 0;
    if (this.revoked) return;
    void this.connect();
  }

  stop(): void {
    this.manualStop = true;
    this.clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.generation++;
    if (ws) {
      try {
        ws.close(1000, "client disconnect");
      } catch {
        /* ignore */
      }
    }
    this.abortActiveOperations("Disconnected by user");
    this.rejectPending(new AgentError("DISCONNECTED", "Local agent disconnected"));
    this.setState("disconnected", { attempt: 0, connectedAt: null });
  }

  /** Called after pairing succeeded with new credentials. */
  reconnectWithNewIdentity(): void {
    this.revoked = false;
    this.stop();
    this.start();
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }
  }

  private rejectPending(err: Error): void {
    for (const [id, p] of this.pendingControl) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingControl.delete(id);
    }
    for (const [id, p] of this.pendingRegistrations) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingRegistrations.delete(id);
    }
  }

  private abortActiveOperations(reason: string): void {
    for (const [, entry] of this.activeOps) {
      clearTimeout(entry.timer);
      entry.controller.abort();
    }
    // Keep entries until their handlers finish? Clear now so late results are not sent.
    this.activeOps.clear();
    this.opts.logger.debug("Aborted active operations", { reason });
  }

  private async connect(): Promise<void> {
    if (this.manualStop || this.revoked) return;
    const deviceId = this.opts.getDeviceId();
    const serverUrl = this.opts.getServerUrl();
    if (!deviceId || !serverUrl) {
      this.setState("unpaired");
      return;
    }
    let credential: string | null = null;
    try {
      credential = await this.opts.getCredential(deviceId);
    } catch (err) {
      this.opts.logger.warn("Failed to read device credential", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.manualStop || this.revoked) return;
    if (!credential) {
      this.setState("unpaired");
      return;
    }

    const gen = ++this.generation;
    this.setState(this.attempt > 0 ? "reconnecting" : "connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(websocketUrlFor(serverUrl), {
        headers: {
          Authorization: `Bearer ${credential}`,
          "X-Device-Id": deviceId,
        },
        handshakeTimeout: 15_000,
        maxPayload: LIMITS.maxMessageBytes,
        perMessageDeflate: false,
        rejectUnauthorized: !this.opts.config.tlsInsecure,
      });
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : "WebSocket creation failed");
      return;
    }
    this.ws = ws;

    ws.on("open", () => {
      if (gen !== this.generation) return;
      this.setState("authenticating");
      this.sendEnvelope(
        makeEnvelope("device.hello", {
          deviceId,
          platform: this.opts.config.platform as Platform,
          agentVersion: AGENT_VERSION,
          hostname: os.hostname().slice(0, 100),
        }),
      );
      this.helloTimeout = setTimeout(() => {
        if (gen === this.generation && this.status.state !== "connected") {
          this.opts.logger.warn("Timed out waiting for server.welcome");
          try {
            ws.close(4000, "welcome timeout");
          } catch {
            /* ignore */
          }
        }
      }, HELLO_TIMEOUT_MS);
      this.helloTimeout.unref?.();
    });

    ws.on("message", (data) => {
      if (gen !== this.generation) return;
      this.handleRawMessage(ws, data);
    });

    ws.on("error", (err) => {
      if (gen !== this.generation) return;
      this.opts.logger.warn("WebSocket error", { error: err.message });
      this.status = { ...this.status, lastError: err.message };
    });

    ws.on("close", (code, reasonBuf) => {
      if (gen !== this.generation) return;
      const reason = reasonBuf.toString("utf8").slice(0, 200);
      this.ws = null;
      this.clearTimers();
      this.abortActiveOperations("Connection closed");
      this.rejectPending(new AgentError("CONNECTION_CLOSED", "Connection to the VPS was closed"));
      if (this.manualStop || this.revoked) {
        if (!this.revoked) this.setState("disconnected", { connectedAt: null });
        return;
      }
      const message = `Connection closed (code ${code}${reason ? `: ${reason}` : ""})`;
      this.scheduleReconnect(message);
    });
  }

  private scheduleReconnect(message: string): void {
    if (this.manualStop || this.revoked) return;
    this.attempt++;
    const { baseMs, maxMs, jitterRatio } = this.opts.config.reconnect;
    const exp = Math.min(maxMs, baseMs * 2 ** Math.min(this.attempt - 1, 20));
    const jitter = 1 + (Math.random() * 2 - 1) * jitterRatio;
    const delay = Math.max(10, Math.round(exp * jitter));
    this.setState("reconnecting", { attempt: this.attempt, lastError: message, connectedAt: null });
    this.opts.logger.info("Reconnecting to VPS", {
      attempt: this.attempt,
      delayMs: delay,
      reason: message,
    });
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private sendEnvelope(envelope: unknown): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      this.opts.logger.warn("Failed to send WebSocket message", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private handleRawMessage(ws: WebSocket, data: RawData): void {
    const text = rawToText(data);
    const parsed = parseServerMessage(text, LIMITS.maxMessageBytes);
    if (!parsed.ok) {
      this.opts.logger.warn("Dropped invalid server message", {
        code: parsed.error.code,
        message: parsed.error.message,
      });
      return;
    }
    const msg = parsed.value;
    switch (msg.type) {
      case "server.welcome": {
        if (msg.payload.deviceId !== this.opts.getDeviceId()) {
          this.opts.logger.error("Server welcomed a different device identity; closing connection");
          ws.close(4003, "identity mismatch");
          return;
        }
        if (this.helloTimeout) {
          clearTimeout(this.helloTimeout);
          this.helloTimeout = null;
        }
        this.attempt = 0;
        this.setState("connected", {
          attempt: 0,
          lastError: null,
          connectedAt: new Date().toISOString(),
        });
        this.startHeartbeat(msg.payload.heartbeatIntervalMs);
        this.registerAllWorkspaces();
        return;
      }
      case "control.response": {
        if (!msg.correlationId) return;
        const pending = this.pendingControl.get(msg.correlationId);
        if (!pending) return;
        this.pendingControl.delete(msg.correlationId);
        clearTimeout(pending.timer);
        if (msg.payload.ok) {
          pending.resolve(msg.payload.result);
        } else {
          const err = msg.payload.error;
          pending.reject(
            new AgentError(
              err?.code ?? "CONTROL_FAILED",
              err?.message ?? "Request failed",
              err?.details,
            ),
          );
        }
        return;
      }
      case "agent.request": {
        if (!msg.correlationId) return;
        void this.handleAgentRequest(msg.correlationId, msg.payload.operation);
        return;
      }
      case "agent.cancel": {
        const entry = this.activeOps.get(msg.payload.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          entry.controller.abort();
        }
        return;
      }
      case "session.status":
      case "session.event": {
        this.opts.onSessionMessage(msg);
        return;
      }
      case "device.revoked": {
        void this.handleDeviceRevoked(msg.payload.reason);
        return;
      }
      case "server.error": {
        this.opts.logger.warn("Server reported an error", {
          code: msg.payload.code,
          message: msg.payload.message,
        });
        if (msg.correlationId) {
          const pending = this.pendingControl.get(msg.correlationId);
          if (pending) {
            this.pendingControl.delete(msg.correlationId);
            clearTimeout(pending.timer);
            pending.reject(new AgentError(msg.payload.code, msg.payload.message));
            return;
          }
        }
        this.opts.onSessionMessage(msg);
        return;
      }
      case "workspace.registered": {
        const pending = this.pendingRegistrations.get(msg.payload.workspaceId);
        if (!pending) return;
        this.pendingRegistrations.delete(msg.payload.workspaceId);
        clearTimeout(pending.timer);
        if (msg.payload.enabled) pending.resolve();
        else
          pending.reject(
            new AgentError("WORKSPACE_REGISTRATION_FAILED", "Server disabled the workspace"),
          );
        return;
      }
    }
  }

  private async handleDeviceRevoked(reason: string): Promise<void> {
    if (this.revoked) return;
    this.revoked = true;
    this.manualStop = true;
    this.clearTimers();
    this.abortActiveOperations("Device revoked");
    this.rejectPending(new AgentError("DEVICE_REVOKED", "Device has been revoked"));
    const ws = this.ws;
    this.ws = null;
    this.generation++;
    if (ws) {
      try {
        ws.close(4003, "revoked");
      } catch {
        /* ignore */
      }
    }
    try {
      await this.opts.onCredentialRevoked();
    } catch (err) {
      this.opts.logger.warn("Failed to delete revoked credential", { error: String(err) });
    }
    this.opts.logger.warn("Device credential revoked", { reason });
    this.setState("revoked", { lastError: reason, connectedAt: null, attempt: 0 });
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const interval = Math.max(100, intervalMs);
    this.heartbeatTimer = setInterval(() => {
      this.sendEnvelope(
        makeEnvelope("device.heartbeat", { activeOperations: this.activeOps.size }),
      );
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  private registerAllWorkspaces(): void {
    for (const ws of this.opts.getWorkspacesForRegistration()) {
      this.sendEnvelope(
        makeEnvelope("workspace.register", {
          workspaceId: ws.workspaceId,
          displayName: ws.displayName,
          canonicalLocalPath: ws.canonicalLocalPath,
        }),
      );
    }
  }

  private async handleAgentRequest(requestId: string, operation: Operation): Promise<void> {
    const now = Date.now();
    for (const [id, cached] of this.recentResponses) {
      if (now - cached.cachedAt > RECENT_RESPONSE_TTL_MS) this.recentResponses.delete(id);
    }
    const cached = this.recentResponses.get(requestId);
    if (cached) {
      // Idempotent redelivery: do NOT re-execute; return the original outcome.
      this.sendAgentResponse(requestId, cached);
      return;
    }
    if (this.activeOps.has(requestId)) return; // already in flight
    if (this.status.state !== "connected") return;

    const controller = new AbortController();
    const entry = {
      controller,
      timer: setTimeout(() => controller.abort(), this.opts.config.limits.operationTimeoutMs),
    };
    entry.timer.unref?.();
    this.activeOps.set(requestId, entry);

    const progress = (phase: string, message?: string) => {
      this.sendEnvelope(
        makeEnvelope(
          "agent.operationProgress",
          { requestId, phase, ...(message ? { message: message.slice(0, 500) } : {}) },
          { correlationId: requestId },
        ),
      );
    };

    let response: CachedResponse;
    try {
      const result = await this.opts.executeOperation(operation, controller.signal, progress);
      response = { ok: true, result, cachedAt: Date.now() };
    } catch (err) {
      response = { ok: false, error: toOperationError(err), cachedAt: Date.now() };
    }
    clearTimeout(entry.timer);
    this.activeOps.delete(requestId);

    // Only cache small results or destructive operations to bound memory.
    const destructive = operation.op === "file.applyPatch" || operation.op === "task.run";
    let cacheable = destructive;
    if (!cacheable && response.ok) {
      try {
        cacheable = JSON.stringify(response.result ?? null).length <= MAX_CACHED_RESULT_CHARS;
      } catch {
        cacheable = false;
      }
    }
    if (cacheable) {
      this.recentResponses.set(requestId, response);
      while (this.recentResponses.size > MAX_RECENT_RESPONSES) {
        const oldest = this.recentResponses.keys().next().value;
        if (oldest === undefined) break;
        this.recentResponses.delete(oldest);
      }
    }
    this.sendAgentResponse(requestId, response);
  }

  private sendAgentResponse(requestId: string, response: CachedResponse): void {
    if (response.ok) {
      this.sendEnvelope(
        makeEnvelope(
          "agent.response",
          { ok: true, result: response.result },
          { correlationId: requestId },
        ),
      );
    } else {
      this.sendEnvelope(
        makeEnvelope(
          "agent.response",
          {
            ok: false,
            error: response.error ?? { code: "INTERNAL_ERROR", message: "Operation failed" },
          },
          { correlationId: requestId },
        ),
      );
    }
  }

  sendControl<T = unknown>(
    type: ControlRequestType,
    payload: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.status.state !== "connected" || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new AgentError("NOT_CONNECTED", "Not connected to the VPS"));
    }
    const correlationId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(correlationId);
        reject(new AgentError("CONTROL_TIMEOUT", "The VPS did not respond in time"));
      }, timeoutMs);
      timer.unref?.();
      this.pendingControl.set(correlationId, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      const ok = this.sendEnvelope({
        protocolVersion: PROTOCOL_VERSION,
        messageId: crypto.randomUUID(),
        correlationId,
        type,
        sentAt: new Date().toISOString(),
        payload,
      });
      if (!ok) {
        clearTimeout(timer);
        this.pendingControl.delete(correlationId);
        reject(new AgentError("NOT_CONNECTED", "Not connected to the VPS"));
      }
    });
  }

  /**
   * Register a workspace and wait for the server acknowledgement when connected.
   * Returns false if the agent is not connected (it will register on next connect).
   */
  registerWorkspace(ws: WorkspaceRegistration): Promise<boolean> {
    if (this.status.state !== "connected") return Promise.resolve(false);
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRegistrations.delete(ws.workspaceId);
        reject(
          new AgentError(
            "WORKSPACE_REGISTRATION_TIMEOUT",
            "Timed out registering workspace with the VPS",
          ),
        );
      }, REGISTER_ACK_TIMEOUT_MS);
      timer.unref?.();
      this.pendingRegistrations.set(ws.workspaceId, {
        resolve: () => resolve(true),
        reject,
        timer,
      });
      const ok = this.sendEnvelope(
        makeEnvelope("workspace.register", {
          workspaceId: ws.workspaceId,
          displayName: ws.displayName,
          canonicalLocalPath: ws.canonicalLocalPath,
        }),
      );
      if (!ok) {
        clearTimeout(timer);
        this.pendingRegistrations.delete(ws.workspaceId);
        resolve(false);
      }
    });
  }

  unregisterWorkspace(workspaceId: string): void {
    if (this.status.state !== "connected") return;
    this.sendEnvelope(makeEnvelope("workspace.unregister", { workspaceId }));
  }
}
