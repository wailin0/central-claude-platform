import crypto from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type {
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
};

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
        agent_version TEXT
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
    `);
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
  }): void {
    this.db
      .prepare(
        `INSERT INTO devices (id, display_name, platform, created_at, last_seen_at, revoked_at, credential_hash, agent_version)
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        device.id,
        device.displayName,
        device.platform,
        device.createdAt,
        device.credentialHash,
        device.agentVersion ?? null,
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
