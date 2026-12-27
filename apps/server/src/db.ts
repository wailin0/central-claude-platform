import crypto from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type {
  AccountPublic,
  AccountRole,
  AuditEvent,
  Device,
  Platform,
  Session,
  SessionState,
  Workspace,
} from "@ccp/shared-types";
import type { AuditInput } from "./auth.js";

// Loaded through createRequire so test runners (Vite 5) that predate
// `node:sqlite` do not try to resolve/bundle the builtin.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

type DeviceRow = {
  id: string;
  display_name: string;
  platform: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  credential_hash: string;
  agent_version: string | null;
  user_id: string | null;
};

export type AccountRecord = {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
  /** `scrypt$...` hash. Never returned by public APIs. */
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
  lastLoginAt: string | null;
};

export type AccountSessionRecord = {
  tokenHash: string;
  accountId: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
};

export type UsageTotals = {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  estimatedTurns: number;
};

export type UsageDailyRow = UsageTotals & { date: string };
export type UsageModelRow = UsageTotals & { model: string };

export type UsageEvent = {
  id: string;
  accountId: string | null;
  deviceId: string | null;
  sessionId: string | null;
  createdAt: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number | null;
  estimated: boolean;
  source: string;
};

export type UsageEventInput = Omit<UsageEvent, "id" | "totalTokens" | "estimated"> & {
  estimated?: boolean;
  totalTokens?: number;
};

type AccountRow = {
  id: string;
  username: string;
  display_name: string;
  role: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
  last_login_at: string | null;
};

type AccountSessionRow = {
  token_hash: string;
  account_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string | null;
};

type UsageEventRow = {
  id: string;
  account_id: string | null;
  device_id: string | null;
  session_id: string | null;
  created_at: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  cost_usd: number | null;
  estimated: number;
  source: string;
};

type UsageAggregateRow = {
  turns: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_creation_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
  estimated_turns: number | null;
};

function toAccount(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role as AccountRole,
    passwordHash: row.password_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    disabledAt: row.disabled_at,
    lastLoginAt: row.last_login_at,
  };
}

export function accountToPublic(account: AccountRecord): AccountPublic {
  return {
    id: account.id,
    username: account.username,
    displayName: account.displayName,
    role: account.role,
  };
}

function toAccountSession(row: AccountSessionRow): AccountSessionRecord {
  return {
    tokenHash: row.token_hash,
    accountId: row.account_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
  };
}

function toUsageEvent(row: UsageEventRow): UsageEvent {
  return {
    id: row.id,
    accountId: row.account_id,
    deviceId: row.device_id,
    sessionId: row.session_id,
    createdAt: row.created_at,
    model: row.model,
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheCreationTokens: Number(row.cache_creation_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    totalTokens:
      Number(row.input_tokens ?? 0) +
      Number(row.output_tokens ?? 0) +
      Number(row.cache_creation_tokens ?? 0) +
      Number(row.cache_read_tokens ?? 0),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    estimated: Number(row.estimated) === 1,
    source: row.source,
  };
}

function toUsageTotals(row: UsageAggregateRow | undefined): UsageTotals {
  const inputTokens = Number(row?.input_tokens ?? 0);
  const outputTokens = Number(row?.output_tokens ?? 0);
  const cacheCreationTokens = Number(row?.cache_creation_tokens ?? 0);
  const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
  return {
    turns: Number(row?.turns ?? 0),
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens,
    costUsd: Number(row?.cost_usd ?? 0),
    estimatedTurns: Number(row?.estimated_turns ?? 0),
  };
}

const USAGE_AGGREGATE_SELECT = `
  COUNT(*) AS turns,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cost_usd), 0) AS cost_usd,
  COALESCE(SUM(CASE WHEN estimated = 1 THEN 1 ELSE 0 END), 0) AS estimated_turns
`;

type WorkspaceRow = {
  id: string;
  device_id: string;
  display_name: string;
  canonical_local_path: string;
  created_at: string;
  last_seen_at: string | null;
  enabled: number;
};

type SessionRow = {
  id: string;
  device_id: string;
  workspace_id: string;
  title: string;
  state: string;
  created_at: string;
  updated_at: string;
  process_id: number | null;
  log_path: string;
  last_error: string | null;
};

type AuditRow = {
  id: string;
  timestamp: string;
  actor_type: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string;
  outcome: string;
  details_json: string;
};

function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    displayName: row.display_name,
    platform: row.platform as Platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    credentialHash: row.credential_hash,
    agentVersion: row.agent_version,
    userId: row.user_id ?? null,
  };
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    deviceId: row.device_id,
    displayName: row.display_name,
    canonicalLocalPath: row.canonical_local_path,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    enabled: row.enabled === 1,
  };
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    deviceId: row.device_id,
    workspaceId: row.workspace_id,
    title: row.title,
    state: row.state as SessionState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    processId: row.process_id,
    logPath: row.log_path,
    lastError: row.last_error,
  };
}

function toAudit(row: AuditRow): AuditEvent {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(row.details_json) as Record<string, unknown>;
  } catch {
    details = {};
  }
  return {
    id: row.id,
    timestamp: row.timestamp,
    actorType: row.actor_type as AuditEvent["actorType"],
    actorId: row.actor_id,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    outcome: row.outcome as AuditEvent["outcome"],
    details,
  };
}

export class MetadataStore {
  private readonly db: DatabaseSyncType;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT,
        credential_hash TEXT NOT NULL,
        agent_version TEXT,
        user_id TEXT
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        canonical_local_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_workspaces_device ON workspaces(device_id);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        process_id INTEGER,
        log_path TEXT NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_by TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        details_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events(timestamp);
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        disabled_at TEXT,
        last_login_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username ON accounts(username);
      CREATE TABLE IF NOT EXISTS account_sessions (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_seen_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        device_id TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        estimated INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_account_time ON usage_events(account_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
    `);

    // Additive migration for databases created before accounts existed.
    const deviceColumns = this.db.prepare("PRAGMA table_info(devices)").all() as unknown as Array<{
      name: string;
    }>;
    if (!deviceColumns.some((c) => c.name === "user_id")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN user_id TEXT");
    }
  }

  close(): void {
    this.db.close();
  }

  // ----- devices -----------------------------------------------------------

  createDevice(device: {
    id: string;
    displayName: string;
    platform: Platform;
    createdAt: string;
    credentialHash: string;
    agentVersion?: string | null;
    userId?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO devices (id, display_name, platform, created_at, last_seen_at, revoked_at, credential_hash, agent_version, user_id)
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        device.id,
        device.displayName,
        device.platform,
        device.createdAt,
        device.credentialHash,
        device.agentVersion ?? null,
        device.userId ?? null,
      );
  }

  getDevice(id: string): Device | null {
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(id) as
      DeviceRow | undefined;
    return row ? toDevice(row) : null;
  }

  listDevices(): Device[] {
    const rows = this.db
      .prepare("SELECT * FROM devices ORDER BY created_at ASC")
      .all() as unknown as DeviceRow[];
    return rows.map(toDevice);
  }

  updateDeviceLastSeen(id: string, at: string): void {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(at, id);
  }

  updateDeviceHello(id: string, agentVersion: string, at: string): void {
    this.db
      .prepare("UPDATE devices SET agent_version = ?, last_seen_at = ? WHERE id = ?")
      .run(agentVersion, at, id);
  }

  revokeDevice(id: string, at: string): boolean {
    const res = this.db
      .prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(at, id);
    return Number(res.changes) > 0;
  }

  updateDeviceCredentialHash(id: string, credentialHash: string): void {
    this.db.prepare("UPDATE devices SET credential_hash = ? WHERE id = ?").run(credentialHash, id);
  }

  listDevicesByAccount(accountId: string): Device[] {
    const rows = this.db
      .prepare("SELECT * FROM devices WHERE user_id = ? ORDER BY created_at ASC")
      .all(accountId) as unknown as DeviceRow[];
    return rows.map(toDevice);
  }

  // ----- accounts ----------------------------------------------------------

  countAccounts(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as
      { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  countActiveAdmins(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM accounts WHERE role = 'admin' AND disabled_at IS NULL")
      .get() as { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  createAccount(account: {
    id: string;
    username: string;
    displayName: string;
    role: AccountRole;
    passwordHash: string;
    createdAt: string;
    updatedAt: string;
  }): AccountRecord {
    this.db
      .prepare(
        `INSERT INTO accounts (id, username, display_name, role, password_hash, created_at, updated_at, disabled_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        account.id,
        account.username,
        account.displayName,
        account.role,
        account.passwordHash,
        account.createdAt,
        account.updatedAt,
      );
    return this.getAccountById(account.id)!;
  }

  getAccountById(id: string): AccountRecord | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as
      AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  getAccountByUsername(username: string): AccountRecord | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE username = ?").get(username) as
      AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  listAccounts(): AccountRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM accounts ORDER BY created_at ASC")
      .all() as unknown as AccountRow[];
    return rows.map(toAccount);
  }

  setAccountDisabled(id: string, disabledAt: string | null, updatedAt: string): boolean {
    const res = this.db
      .prepare("UPDATE accounts SET disabled_at = ?, updated_at = ? WHERE id = ?")
      .run(disabledAt, updatedAt, id);
    return Number(res.changes) > 0;
  }

  setAccountPasswordHash(id: string, passwordHash: string, updatedAt: string): boolean {
    const res = this.db
      .prepare("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(passwordHash, updatedAt, id);
    return Number(res.changes) > 0;
  }

  touchAccountLogin(id: string, at: string): void {
    this.db.prepare("UPDATE accounts SET last_login_at = ? WHERE id = ?").run(at, id);
  }

  // ----- account web sessions ----------------------------------------------

  createAccountSession(session: AccountSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO account_sessions (token_hash, account_id, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        session.tokenHash,
        session.accountId,
        session.createdAt,
        session.expiresAt,
        session.lastSeenAt,
      );
  }

  getAccountSession(tokenHash: string): AccountSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM account_sessions WHERE token_hash = ?")
      .get(tokenHash) as AccountSessionRow | undefined;
    return row ? toAccountSession(row) : null;
  }

  touchAccountSession(tokenHash: string, at: string): void {
    this.db
      .prepare("UPDATE account_sessions SET last_seen_at = ? WHERE token_hash = ?")
      .run(at, tokenHash);
  }

  deleteAccountSession(tokenHash: string): boolean {
    const res = this.db.prepare("DELETE FROM account_sessions WHERE token_hash = ?").run(tokenHash);
    return Number(res.changes) > 0;
  }

  deleteAccountSessionsForAccount(accountId: string): number {
    const res = this.db.prepare("DELETE FROM account_sessions WHERE account_id = ?").run(accountId);
    return Number(res.changes);
  }

  purgeAccountSessions(nowIso: string): number {
    const res = this.db.prepare("DELETE FROM account_sessions WHERE expires_at <= ?").run(nowIso);
    return Number(res.changes);
  }

  // ----- usage accounting --------------------------------------------------

  insertUsageEvent(input: UsageEventInput): UsageEvent {
    const event: UsageEvent = {
      id: crypto.randomUUID(),
      accountId: input.accountId,
      deviceId: input.deviceId,
      sessionId: input.sessionId,
      createdAt: input.createdAt,
      model: input.model,
      inputTokens: Math.max(0, Math.round(input.inputTokens)),
      outputTokens: Math.max(0, Math.round(input.outputTokens)),
      cacheCreationTokens: Math.max(0, Math.round(input.cacheCreationTokens)),
      cacheReadTokens: Math.max(0, Math.round(input.cacheReadTokens)),
      totalTokens: 0,
      costUsd:
        input.costUsd === null || input.costUsd === undefined || !Number.isFinite(input.costUsd)
          ? null
          : input.costUsd,
      estimated: input.estimated === true,
      source: input.source,
    };
    const computed =
      input.totalTokens !== undefined
        ? Math.max(0, Math.round(input.totalTokens))
        : event.inputTokens +
          event.outputTokens +
          event.cacheCreationTokens +
          event.cacheReadTokens;
    event.totalTokens = computed;
    this.db
      .prepare(
        `INSERT INTO usage_events (id, account_id, device_id, session_id, created_at, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, cost_usd, estimated, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.accountId,
        event.deviceId,
        event.sessionId,
        event.createdAt,
        event.model,
        event.inputTokens,
        event.outputTokens,
        event.cacheCreationTokens,
        event.cacheReadTokens,
        event.costUsd,
        event.estimated ? 1 : 0,
        event.source,
      );
    return event;
  }

  getUsageTotals(accountId?: string | null, sinceIso?: string): UsageTotals {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (typeof accountId === "string") {
      clauses.push("account_id = ?");
      params.push(accountId);
    }
    if (sinceIso) {
      clauses.push("created_at >= ?");
      params.push(sinceIso);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = this.db
      .prepare(`SELECT ${USAGE_AGGREGATE_SELECT} FROM usage_events ${where}`)
      .get(...params) as UsageAggregateRow | undefined;
    return toUsageTotals(row);
  }

  getUsageDaily(accountId: string, sinceIso: string): UsageDailyRow[] {
    const rows = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, ${USAGE_AGGREGATE_SELECT}
         FROM usage_events
         WHERE account_id = ? AND created_at >= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(accountId, sinceIso) as unknown as Array<UsageAggregateRow & { day: string }>;
    return rows.map((row) => ({ date: row.day, ...toUsageTotals(row) }));
  }

  getUsageByModel(accountId: string, sinceIso?: string): UsageModelRow[] {
    const clauses = ["account_id = ?"];
    const params = [accountId];
    if (sinceIso) {
      clauses.push("created_at >= ?");
      params.push(sinceIso);
    }
    const rows = this.db
      .prepare(
        `SELECT COALESCE(model, 'unknown') AS model, ${USAGE_AGGREGATE_SELECT}
         FROM usage_events
         WHERE ${clauses.join(" AND ")}
         GROUP BY COALESCE(model, 'unknown')
         ORDER BY SUM(input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens) DESC`,
      )
      .all(...params) as unknown as Array<UsageAggregateRow & { model: string }>;
    return rows.map((row) => ({ model: row.model, ...toUsageTotals(row) }));
  }

  listUsageEvents(
    opts: {
      accountId?: string;
      sinceIso?: string;
      limit?: number;
    } = {},
  ): UsageEvent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.accountId) {
      clauses.push("account_id = ?");
      params.push(opts.accountId);
    }
    if (opts.sinceIso) {
      clauses.push("created_at >= ?");
      params.push(opts.sinceIso);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
    const rows = this.db
      .prepare(`SELECT * FROM usage_events ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as unknown as UsageEventRow[];
    return rows.map(toUsageEvent);
  }

  purgeUsageBefore(cutoffIso: string): number {
    const res = this.db.prepare("DELETE FROM usage_events WHERE created_at < ?").run(cutoffIso);
    return Number(res.changes);
  }

  listSessionsForAccount(accountId: string): Session[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s JOIN devices d ON d.id = s.device_id
         WHERE d.user_id = ? ORDER BY s.created_at DESC`,
      )
      .all(accountId) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  countSessionsForAccount(accountId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM sessions s JOIN devices d ON d.id = s.device_id WHERE d.user_id = ?`,
      )
      .get(accountId) as { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  // ----- pairing codes -----------------------------------------------------

  createPairingCode(
    codeHash: string,
    createdAt: string,
    expiresAt: string,
    createdBy: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO pairing_codes (code_hash, created_at, expires_at, used_at, created_by) VALUES (?, ?, ?, NULL, ?)",
      )
      .run(codeHash, createdAt, expiresAt, createdBy);
  }

  /**
   * Atomically mark a pairing code as used if it exists, is unused and unexpired.
   * Returns true only for the single successful consumer.
   */
  consumePairingCode(codeHash: string, nowIso: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?",
      )
      .run(nowIso, codeHash, nowIso);
    return Number(res.changes) === 1;
  }

  purgePairingCodes(beforeIso: string): number {
    const res = this.db.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?").run(beforeIso);
    return Number(res.changes);
  }

  // ----- workspaces --------------------------------------------------------

  registerWorkspace(workspace: Workspace): void {
    this.db
      .prepare(
        `INSERT INTO workspaces (id, device_id, display_name, canonical_local_path, created_at, last_seen_at, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           canonical_local_path = excluded.canonical_local_path,
           last_seen_at = excluded.last_seen_at,
           enabled = excluded.enabled
         WHERE workspaces.device_id = excluded.device_id`,
      )
      .run(
        workspace.id,
        workspace.deviceId,
        workspace.displayName,
        workspace.canonicalLocalPath,
        workspace.createdAt,
        workspace.lastSeenAt,
        workspace.enabled ? 1 : 0,
      );
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      WorkspaceRow | undefined;
    return row ? toWorkspace(row) : null;
  }

  listWorkspacesByDevice(deviceId: string): Workspace[] {
    const rows = this.db
      .prepare("SELECT * FROM workspaces WHERE device_id = ? ORDER BY created_at ASC")
      .all(deviceId) as unknown as WorkspaceRow[];
    return rows.map(toWorkspace);
  }

  /**
   * Moves a workspace registration to another device owned by the same account
   * (used when an agent signs in again and receives a fresh device identity).
   */
  transferWorkspace(id: string, fromDeviceId: string, toDeviceId: string, at: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE workspaces SET device_id = ?, last_seen_at = ? WHERE id = ? AND device_id = ?",
      )
      .run(toDeviceId, at, id, fromDeviceId);
    return Number(res.changes) > 0;
  }

  setWorkspaceEnabled(id: string, enabled: boolean, at: string): boolean {
    const res = this.db
      .prepare("UPDATE workspaces SET enabled = ?, last_seen_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, at, id);
    return Number(res.changes) > 0;
  }

  // ----- sessions ----------------------------------------------------------

  insertSession(session: Session): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, device_id, workspace_id, title, state, created_at, updated_at, process_id, log_path, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.deviceId,
        session.workspaceId,
        session.title,
        session.state,
        session.createdAt,
        session.updatedAt,
        session.processId,
        session.logPath,
        session.lastError,
      );
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
      SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  listSessionsByDevice(deviceId: string): Session[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE device_id = ? ORDER BY created_at DESC")
      .all(deviceId) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  listAllSessions(): Session[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY created_at DESC")
      .all() as unknown as SessionRow[];
    return rows.map(toSession);
  }

  updateSession(
    id: string,
    patch: Partial<Pick<Session, "title" | "state" | "updatedAt" | "processId" | "lastError">>,
  ): Session | null {
    const current = this.getSession(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE sessions SET title = ?, state = ?, updated_at = ?, process_id = ?, last_error = ? WHERE id = ?`,
      )
      .run(next.title, next.state, next.updatedAt, next.processId, next.lastError, id);
    return next;
  }

  // ----- audit -------------------------------------------------------------

  insertAudit(input: AuditInput, nowIso: string): AuditEvent {
    const event: AuditEvent = {
      id: crypto.randomUUID(),
      timestamp: nowIso,
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      outcome: input.outcome,
      details: input.details ?? {},
    };
    this.db
      .prepare(
        `INSERT INTO audit_events (id, timestamp, actor_type, actor_id, action, resource_type, resource_id, outcome, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.timestamp,
        event.actorType,
        event.actorId,
        event.action,
        event.resourceType,
        event.resourceId,
        event.outcome,
        JSON.stringify(event.details),
      );
    return event;
  }

  listAudit(limit = 200): AuditEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_events ORDER BY timestamp DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 5000))) as unknown as AuditRow[];
    return rows.map(toAudit);
  }

  purgeAuditBefore(cutoffIso: string): number {
    const res = this.db.prepare("DELETE FROM audit_events WHERE timestamp < ?").run(cutoffIso);
    return Number(res.changes);
  }
}
