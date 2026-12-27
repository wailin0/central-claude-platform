import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { AccountPublic } from "@ccp/shared-types";
import {
  accountLoginRequestSchema,
  accountPasswordSchema,
  accountRoleSchema,
  accountUsernameSchema,
} from "@ccp/protocol";
import type { Logger } from "@ccp/logging";
import {
  DUMMY_PASSWORD_HASH,
  generateAccountSessionToken,
  generateDeviceCredential,
  hashAccountSessionToken,
  hashPassword,
  sha256Hex,
  timingSafeEqualStrings,
  verifyPassword,
  type AuditInput,
} from "../auth.js";
import { getAdminAsset } from "../admin-web.js";
import type { ServerConfig } from "../config.js";
import { accountToPublic, type AccountRecord, type MetadataStore } from "../db.js";
import { GatewayError } from "../errors.js";

export const ADMIN_SESSION_COOKIE = "ccp_admin_session";
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_LOGIN_BODY_BYTES = 16 * 1024;
const MAX_ADMIN_BODY_BYTES = 32 * 1024;

const ACCOUNT_CREATE_SCHEMA = z
  .object({
    username: accountUsernameSchema,
    password: accountPasswordSchema,
    displayName: z.string().trim().min(1).max(80).optional(),
    role: accountRoleSchema.optional(),
  })
  .strict();

const ADMIN_LOGIN_SCHEMA = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(200),
  })
  .strict();

const SETUP_SCHEMA = z
  .object({
    username: accountUsernameSchema,
    password: accountPasswordSchema,
    displayName: z.string().trim().min(1).max(80).optional(),
    setupToken: z.string().max(256).optional(),
  })
  .strict();

const PASSWORD_ONLY_SCHEMA = z.object({ password: accountPasswordSchema }).strict();
const CHANGE_PASSWORD_SCHEMA = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: accountPasswordSchema,
  })
  .strict();

export type AccountRoutesDeps = {
  config: ServerConfig;
  store: MetadataStore;
  logger: Logger;
  now: () => Date;
  recordAudit: (input: AuditInput) => void;
  getClientIp: (req: IncomingMessage) => string;
  allowLoginAttempt: (ip: string) => boolean;
  isLoopback: (req: IncomingMessage) => boolean;
  isDeviceConnected: (deviceId: string) => boolean;
  /** Revokes a device row and closes/stops everything attached to it. Returns true when newly revoked. */
  revokeDevice: (deviceId: string, reason: string) => Promise<boolean>;
};

export type AccountRoutes = {
  /** Handles account/device-login and admin website requests. Returns false when the path is not handled here. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean>;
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

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      // Ignore cookies with malformed percent-encoding instead of failing the request.
    }
  }
  return out;
}

function isSecureRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (!trustProxy) return false;
  const proto = req.headers["x-forwarded-proto"];
  const first = Array.isArray(proto) ? proto[0] : proto;
  return typeof first === "string" && first.split(",")[0]!.trim().toLowerCase() === "https";
}

function adminAccountShape(account: AccountRecord): AccountPublic & {
  disabledAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
} {
  return {
    ...accountToPublic(account),
    disabledAt: account.disabledAt,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    lastLoginAt: account.lastLoginAt,
  };
}

export function createAccountRoutes(deps: AccountRoutesDeps): AccountRoutes {
  const { config, store, logger } = deps;
  const nowDate = () => deps.now();
  const nowIso = () => nowDate().toISOString();

  function audit(input: AuditInput): void {
    deps.recordAudit(input);
  }

  function cookieHeader(req: IncomingMessage, token: string, maxAgeSec: number): string {
    const parts = [
      `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
      "Path=/admin",
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req, config.trustProxy)) parts.push("Secure");
    return parts.join("; ");
  }

  function createAdminSession(
    req: IncomingMessage,
    res: ServerResponse,
    accountId: string,
  ): { expiresAt: string } {
    const token = generateAccountSessionToken();
    const nowMs = nowDate().getTime();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ADMIN_SESSION_TTL_MS).toISOString();
    store.createAccountSession({
      tokenHash: hashAccountSessionToken(token),
      accountId,
      createdAt,
      expiresAt,
      lastSeenAt: createdAt,
    });
    res.setHeader("set-cookie", cookieHeader(req, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000)));
    return { expiresAt };
  }

  function clearAdminCookie(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader("set-cookie", cookieHeader(req, "", 0));
  }

  function authenticateAdmin(
    req: IncomingMessage,
  ): { account: AccountRecord; tokenHash: string } | null {
    const token = parseCookies(req)[ADMIN_SESSION_COOKIE];
    if (!token) return null;
    const tokenHash = hashAccountSessionToken(token);
    const session = store.getAccountSession(tokenHash);
    if (!session) return null;
    const nowMs = nowDate().getTime();
    if (Date.parse(session.expiresAt) <= nowMs) {
      store.deleteAccountSession(tokenHash);
      return null;
    }
    const account = store.getAccountById(session.accountId);
    if (!account || account.disabledAt || account.role !== "admin") {
      store.deleteAccountSession(tokenHash);
      return null;
    }
    store.touchAccountSession(tokenHash, new Date(nowMs).toISOString());
    return { account, tokenHash };
  }

  function requireAdmin(req: IncomingMessage): { account: AccountRecord; tokenHash: string } {
    const auth = authenticateAdmin(req);
    if (!auth) throw new GatewayError("UNAUTHORIZED", "Admin authentication required", 401);
    return auth;
  }

  /** Rejects cross-origin state-changing browser requests (defence in depth on top of SameSite=Strict). */
  function ensureSameOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (!origin) return;
    const host = req.headers.host;
    if (!host) throw new GatewayError("FORBIDDEN_ORIGIN", "Missing Host header", 403);
    const proto = isSecureRequest(req, config.trustProxy) ? "https" : "http";
    if (origin !== `${proto}://${host}`) {
      throw new GatewayError("FORBIDDEN_ORIGIN", "Cross-origin request is not allowed", 403);
    }
  }

  function buildAccountSummary(account: AccountRecord) {
    const devices = store.listDevicesByAccount(account.id);
    return {
      ...adminAccountShape(account),
      deviceCount: devices.length,
      activeDeviceCount: devices.filter((d) => !d.revokedAt && deps.isDeviceConnected(d.id)).length,
      sessionCount: store.countSessionsForAccount(account.id),
      usage: store.getUsageTotals(account.id),
    };
  }

  function adminDevices(accountId: string) {
    return store.listDevicesByAccount(accountId).map((d) => ({
      id: d.id,
      displayName: d.displayName,
      platform: d.platform,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      revokedAt: d.revokedAt,
      agentVersion: d.agentVersion ?? null,
      connected: deps.isDeviceConnected(d.id),
    }));
  }

  // ----- device login (called by the local agent during VS Code login) ------

  async function handleDeviceLogin(
    req: IncomingMessage,
    res: ServerResponse,
    ip: string,
  ): Promise<void> {
    if (!deps.allowLoginAttempt(ip)) {
      audit({
        actorType: "system",
        actorId: "gateway",
        action: "account.login",
        resourceType: "account",
        resourceId: "rate-limited",
        outcome: "denied",
        details: { reason: "rate_limited" },
      });
      throw new GatewayError("RATE_LIMITED", "Too many login attempts; try again later", 429);
    }
    const raw = await readBody(req, MAX_LOGIN_BODY_BYTES);
    const parsed = accountLoginRequestSchema.safeParse(parseJsonBody(raw));
    if (!parsed.success) {
      throw new GatewayError("INVALID_REQUEST", "Invalid login request", 400);
    }
    const body = parsed.data;
    const username = accountUsernameSchema.safeParse(body.username);
    const account = username.success ? store.getAccountByUsername(username.data) : null;
    // Verify against a dummy hash for unknown usernames so timing does not
    // reveal whether an account exists.
    const passwordOk = verifyPassword(body.password, account?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!account || !passwordOk) {
      audit({
        actorType: "system",
        actorId: "gateway",
        action: "account.login",
        resourceType: "account",
        resourceId: username.success ? username.data.slice(0, 64) : "invalid",
        outcome: "denied",
        details: { reason: "invalid_credentials" },
      });
      throw new GatewayError("INVALID_CREDENTIALS", "Invalid username or password", 401);
    }
    if (account.disabledAt) {
      audit({
        actorType: "account",
        actorId: account.id,
        action: "account.login",
        resourceType: "account",
        resourceId: account.id,
        outcome: "denied",
        details: { reason: "account_disabled" },
      });
      throw new GatewayError("ACCOUNT_DISABLED", "This account has been disabled", 403);
    }

    const now = nowIso();
    const deviceId = crypto.randomUUID();
    const credential = generateDeviceCredential();
    const displayName = body.displayName.trim().slice(0, 80) || "computer";
    store.createDevice({
      id: deviceId,
      displayName,
      platform: body.platform,
      createdAt: now,
      credentialHash: sha256Hex(credential),
      agentVersion: body.agentVersion ?? null,
      userId: account.id,
    });
    store.touchAccountLogin(account.id, now);
    audit({
      actorType: "account",
      actorId: account.id,
      action: "account.login",
      resourceType: "device",
      resourceId: deviceId,
      outcome: "allowed",
      details: { platform: body.platform, displayName, deviceId },
    });
    sendJson(res, 201, {
      deviceId,
      credential,
      serverTime: now,
      account: accountToPublic(account),
    });
  }

  // ----- admin website API ---------------------------------------------------

  async function handleAdminApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
  ): Promise<void> {
    const pathname = url.pathname;
    const ip = deps.getClientIp(req);

    if (method === "GET" && pathname === "/admin/api/status") {
      sendJson(res, 200, {
        ok: true,
        setupRequired: store.countAccounts() === 0,
        setupTokenRequired: config.ownerToken !== null,
      });
      return;
    }

    if (method !== "GET" && method !== "HEAD") ensureSameOrigin(req);

    if (method === "POST" && pathname === "/admin/api/setup") {
      if (!deps.allowLoginAttempt(ip)) {
        throw new GatewayError("RATE_LIMITED", "Too many attempts; try again later", 429);
      }
      if (store.countAccounts() > 0) {
        throw new GatewayError("ALREADY_SET_UP", "Admin setup has already been completed", 409);
      }
      const raw = await readBody(req, MAX_ADMIN_BODY_BYTES);
      const parsed = SETUP_SCHEMA.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError("INVALID_REQUEST", "Invalid setup request", 400);
      }
      const setup = parsed.data;
      if (config.ownerToken) {
        if (!setup.setupToken || !timingSafeEqualStrings(setup.setupToken, config.ownerToken)) {
          audit({
            actorType: "system",
            actorId: "gateway",
            action: "account.setup",
            resourceType: "account",
            resourceId: "setup",
            outcome: "denied",
            details: { reason: "invalid_setup_token" },
          });
          throw new GatewayError("INVALID_SETUP_TOKEN", "Setup token is invalid", 403);
        }
      } else if (!deps.isLoopback(req)) {
        audit({
          actorType: "system",
          actorId: "gateway",
          action: "account.setup",
          resourceType: "account",
          resourceId: "setup",
          outcome: "denied",
          details: { reason: "not_loopback" },
        });
        throw new GatewayError(
          "SETUP_FORBIDDEN",
          "Configure CCP_OWNER_TOKEN to allow first-admin setup from a remote address",
          403,
        );
      }
      const now = nowIso();
      const account = store.createAccount({
        id: crypto.randomUUID(),
        username: setup.username,
        displayName: setup.displayName ?? setup.username,
        role: "admin",
        passwordHash: hashPassword(setup.password),
        createdAt: now,
        updatedAt: now,
      });
      const { expiresAt } = createAdminSession(req, res, account.id);
      audit({
        actorType: "account",
        actorId: account.id,
        action: "account.setup",
        resourceType: "account",
        resourceId: account.id,
        outcome: "allowed",
        details: { username: account.username },
      });
      sendJson(res, 201, { ok: true, account: accountToPublic(account), expiresAt });
      return;
    }

    if (method === "POST" && pathname === "/admin/api/login") {
      if (!deps.allowLoginAttempt(ip)) {
        audit({
          actorType: "system",
          actorId: "gateway",
          action: "admin.login",
          resourceType: "account",
          resourceId: "rate-limited",
          outcome: "denied",
          details: { reason: "rate_limited" },
        });
        throw new GatewayError("RATE_LIMITED", "Too many login attempts; try again later", 429);
      }
      if (store.countAccounts() === 0) {
        throw new GatewayError("SETUP_REQUIRED", "Create the first admin account first", 409);
      }
      const raw = await readBody(req, MAX_ADMIN_BODY_BYTES);
      const parsed = ADMIN_LOGIN_SCHEMA.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError("INVALID_REQUEST", "Invalid login request", 400);
      }
      const username = accountUsernameSchema.safeParse(parsed.data.username);
      const account = username.success ? store.getAccountByUsername(username.data) : null;
      const passwordOk = verifyPassword(
        parsed.data.password,
        account?.passwordHash ?? DUMMY_PASSWORD_HASH,
      );
      if (!account || !passwordOk) {
        audit({
          actorType: "system",
          actorId: "gateway",
          action: "admin.login",
          resourceType: "account",
          resourceId: username.success ? username.data.slice(0, 64) : "invalid",
          outcome: "denied",
          details: { reason: "invalid_credentials" },
        });
        throw new GatewayError("INVALID_CREDENTIALS", "Invalid username or password", 401);
      }
      if (account.disabledAt) {
        audit({
          actorType: "account",
          actorId: account.id,
          action: "admin.login",
          resourceType: "account",
          resourceId: account.id,
          outcome: "denied",
          details: { reason: "account_disabled" },
        });
        throw new GatewayError("ACCOUNT_DISABLED", "This account has been disabled", 403);
      }
      if (account.role !== "admin") {
        audit({
          actorType: "account",
          actorId: account.id,
          action: "admin.login",
          resourceType: "account",
          resourceId: account.id,
          outcome: "denied",
          details: { reason: "admin_required" },
        });
        throw new GatewayError("ADMIN_REQUIRED", "This account does not have admin access", 403);
      }
      const now = nowIso();
      store.touchAccountLogin(account.id, now);
      const { expiresAt } = createAdminSession(req, res, account.id);
      audit({
        actorType: "account",
        actorId: account.id,
        action: "admin.login",
        resourceType: "account",
        resourceId: account.id,
        outcome: "allowed",
        details: {},
      });
      sendJson(res, 200, { ok: true, account: accountToPublic(account), expiresAt });
      return;
    }

    if (method === "POST" && pathname === "/admin/api/logout") {
      req.resume();
      const existing = authenticateAdmin(req);
      if (existing) {
        store.deleteAccountSession(existing.tokenHash);
        audit({
          actorType: "account",
          actorId: existing.account.id,
          action: "admin.logout",
          resourceType: "account",
          resourceId: existing.account.id,
          outcome: "allowed",
          details: {},
        });
      }
      clearAdminCookie(req, res);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Everything below requires an authenticated admin session.
    const admin = requireAdmin(req);

    if (method === "GET" && pathname === "/admin/api/me") {
      sendJson(res, 200, { ok: true, account: accountToPublic(admin.account) });
      return;
    }

    if (method === "POST" && pathname === "/admin/api/me/password") {
      const raw = await readBody(req, MAX_ADMIN_BODY_BYTES);
      const parsed = CHANGE_PASSWORD_SCHEMA.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError(
          "INVALID_REQUEST",
          "Current password and a new password of at least 10 characters are required",
          400,
        );
      }
      if (!verifyPassword(parsed.data.currentPassword, admin.account.passwordHash)) {
        throw new GatewayError("INVALID_CREDENTIALS", "Current password is incorrect", 401);
      }
      const now = nowIso();
      store.setAccountPasswordHash(admin.account.id, hashPassword(parsed.data.newPassword), now);
      store.deleteAccountSessionsForAccount(admin.account.id);
      createAdminSession(req, res, admin.account.id);
      audit({
        actorType: "account",
        actorId: admin.account.id,
        action: "account.me_password",
        resourceType: "account",
        resourceId: admin.account.id,
        outcome: "allowed",
        details: {},
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && pathname === "/admin/api/overview") {
      const accounts = store.listAccounts();
      const devices = store.listDevices();
      const sessions = store.listAllSessions();
      const totals = {
        accounts: accounts.length,
        activeAccounts: accounts.filter((a) => !a.disabledAt).length,
        devices: devices.length,
        connectedDevices: devices.filter((d) => deps.isDeviceConnected(d.id)).length,
        sessions: sessions.length,
        usage: store.getUsageTotals(),
      };
      sendJson(res, 200, {
        ok: true,
        me: accountToPublic(admin.account),
        totals,
        accounts: accounts.map(buildAccountSummary),
        recentAudit: store.listAudit(25),
      });
      return;
    }

    if (method === "GET" && pathname === "/admin/api/accounts") {
      sendJson(res, 200, {
        ok: true,
        accounts: store.listAccounts().map(buildAccountSummary),
      });
      return;
    }

    if (method === "POST" && pathname === "/admin/api/accounts") {
      const raw = await readBody(req, MAX_ADMIN_BODY_BYTES);
      const parsed = ACCOUNT_CREATE_SCHEMA.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError(
          "INVALID_REQUEST",
          "Username (3–32 chars: a–z, 0–9, dot, underscore, hyphen) and a password of at least 10 characters are required",
          400,
        );
      }
      const body = parsed.data;
      if (store.getAccountByUsername(body.username)) {
        throw new GatewayError("USERNAME_TAKEN", "That username is already taken", 409);
      }
      const now = nowIso();
      const account = store.createAccount({
        id: crypto.randomUUID(),
        username: body.username,
        displayName: body.displayName ?? body.username,
        role: body.role ?? "user",
        passwordHash: hashPassword(body.password),
        createdAt: now,
        updatedAt: now,
      });
      audit({
        actorType: "account",
        actorId: admin.account.id,
        action: "account.create",
        resourceType: "account",
        resourceId: account.id,
        outcome: "allowed",
        details: { username: account.username, role: account.role },
      });
      sendJson(res, 201, { ok: true, account: buildAccountSummary(account) });
      return;
    }

    const accountMatch = /^\/admin\/api\/accounts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && accountMatch) {
      const accountId = decodeURIComponent(accountMatch[1]!);
      const account = store.getAccountById(accountId);
      if (!account) throw new GatewayError("ACCOUNT_NOT_FOUND", "Account not found", 404);
      const daysRaw = Number(url.searchParams.get("days") ?? "30");
      const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(365, Math.floor(daysRaw))) : 30;
      const sinceIso = new Date(nowDate().getTime() - days * 86_400_000).toISOString();
      sendJson(res, 200, {
        ok: true,
        account: adminAccountShape(account),
        usage: {
          allTime: store.getUsageTotals(account.id),
          range: {
            days,
            since: sinceIso,
            totals: store.getUsageTotals(account.id, sinceIso),
            byModel: store.getUsageByModel(account.id, sinceIso),
            daily: store.getUsageDaily(account.id, sinceIso),
          },
          recent: store.listUsageEvents({ accountId: account.id, limit: 100 }),
        },
        devices: adminDevices(account.id),
        sessions: store.listSessionsForAccount(account.id),
      });
      return;
    }

    const accountActionMatch = /^\/admin\/api\/accounts\/([^/]+)\/(disable|enable|password)$/.exec(
      pathname,
    );
    if (method === "POST" && accountActionMatch) {
      const accountId = decodeURIComponent(accountActionMatch[1]!);
      const action = accountActionMatch[2]!;
      const target = store.getAccountById(accountId);
      if (!target) throw new GatewayError("ACCOUNT_NOT_FOUND", "Account not found", 404);

      if (action === "disable") {
        req.resume();
        if (target.id === admin.account.id) {
          throw new GatewayError("CANNOT_DISABLE_SELF", "You cannot disable your own account", 409);
        }
        if (!target.disabledAt && target.role === "admin" && store.countActiveAdmins() <= 1) {
          throw new GatewayError("LAST_ADMIN", "Cannot disable the last active admin account", 409);
        }
        const now = nowIso();
        store.setAccountDisabled(target.id, target.disabledAt ?? now, now);
        store.deleteAccountSessionsForAccount(target.id);
        let revokedDevices = 0;
        for (const device of store.listDevicesByAccount(target.id)) {
          if (device.revokedAt) continue;
          if (await deps.revokeDevice(device.id, "Account disabled")) revokedDevices++;
        }
        audit({
          actorType: "account",
          actorId: admin.account.id,
          action: "account.disable",
          resourceType: "account",
          resourceId: target.id,
          outcome: "allowed",
          details: { revokedDevices, alreadyDisabled: Boolean(target.disabledAt) },
        });
        sendJson(res, 200, {
          ok: true,
          account: buildAccountSummary(store.getAccountById(target.id) ?? target),
        });
        return;
      }

      if (action === "enable") {
        req.resume();
        const now = nowIso();
        store.setAccountDisabled(target.id, null, now);
        audit({
          actorType: "account",
          actorId: admin.account.id,
          action: "account.enable",
          resourceType: "account",
          resourceId: target.id,
          outcome: "allowed",
          details: {},
        });
        sendJson(res, 200, {
          ok: true,
          account: buildAccountSummary(store.getAccountById(target.id) ?? target),
        });
        return;
      }

      // action === "password"
      const raw = await readBody(req, MAX_ADMIN_BODY_BYTES);
      const parsed = PASSWORD_ONLY_SCHEMA.safeParse(parseJsonBody(raw));
      if (!parsed.success) {
        throw new GatewayError(
          "INVALID_REQUEST",
          "A password of at least 10 characters is required",
          400,
        );
      }
      const now = nowIso();
      store.setAccountPasswordHash(target.id, hashPassword(parsed.data.password), now);
      store.deleteAccountSessionsForAccount(target.id);
      if (target.id === admin.account.id) createAdminSession(req, res, target.id);
      audit({
        actorType: "account",
        actorId: admin.account.id,
        action: "account.password_reset",
        resourceType: "account",
        resourceId: target.id,
        outcome: "allowed",
        details: {},
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    const deviceRevokeMatch = /^\/admin\/api\/devices\/([^/]+)\/revoke$/.exec(pathname);
    if (method === "POST" && deviceRevokeMatch) {
      req.resume();
      const deviceId = decodeURIComponent(deviceRevokeMatch[1]!);
      const device = store.getDevice(deviceId);
      if (!device) throw new GatewayError("DEVICE_NOT_FOUND", "Device not found", 404);
      const changed = await deps.revokeDevice(deviceId, "Revoked by admin");
      audit({
        actorType: "account",
        actorId: admin.account.id,
        action: "device.revoke",
        resourceType: "device",
        resourceId: deviceId,
        outcome: "allowed",
        details: { source: "admin-web", alreadyRevoked: !changed },
      });
      sendJson(res, 200, { ok: true, revoked: true, alreadyRevoked: !changed, deviceId });
      return;
    }

    throw new GatewayError("NOT_FOUND", "Not found", 404);
  }

  function sendAdminPage(res: ServerResponse, contentType: string, body: string): void {
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
    res.end(body);
  }

  return {
    async handle(req, res, url, method) {
      const pathname = url.pathname;

      if (method === "POST" && pathname === "/api/auth/login") {
        await handleDeviceLogin(req, res, deps.getClientIp(req));
        return true;
      }

      if (method === "GET" && pathname === "/") {
        const accept = String(req.headers.accept ?? "");
        if (accept.includes("text/html")) {
          res.writeHead(302, { location: "/admin", "cache-control": "no-store" });
          res.end();
          return true;
        }
        return false;
      }

      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        if (pathname.startsWith("/admin/api/")) {
          await handleAdminApi(req, res, url, method);
          return true;
        }
        if (method === "GET" || method === "HEAD") {
          const asset = getAdminAsset(pathname);
          if (asset) {
            sendAdminPage(res, asset.contentType, method === "HEAD" ? "" : asset.body);
            return true;
          }
        }
        logger.debug("Unknown admin path", { pathname });
        throw new GatewayError("NOT_FOUND", "Not found", 404);
      }

      return false;
    },
  };
}
