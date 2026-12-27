import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@ccp/logging";
import { createGateway, loadServerConfig, type Gateway } from "../../apps/server/src/index.js";

let tmp: string;
let gateway: Gateway;
let sockPath: string;
let nowMs: number;

const DAY = 86_400_000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

beforeEach(async () => {
  tmp = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-retention-")),
  );
  sockPath = `/tmp/ccp-ret-${process.pid}-${crypto.randomBytes(4).toString("hex")}.sock`;
  nowMs = T0;
  gateway = await createGateway(
    {
      dataDir: path.join(tmp, "data"),
      dbPath: ":memory:",
      ipcSocketPath: sockPath,
      host: "127.0.0.1",
      port: 0,
      ownerToken: null,
      logLevel: "error",
      clock: () => new Date(nowMs),
    },
    { logger: silentLogger },
  );
});

afterEach(async () => {
  await gateway.close();
  if (process.platform !== "win32") await fs.promises.rm(sockPath, { force: true });
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

describe("retention defaults", () => {
  it("defaults to 30-day transcripts and 90-day audit retention, configurable by env", () => {
    const defaults = loadServerConfig({}, { dataDir: path.join(tmp, "cfg-data") });
    expect(defaults.retention.transcriptDays).toBe(30);
    expect(defaults.retention.auditDays).toBe(90);
    expect(defaults.retention.sweepIntervalMs).toBe(60 * 60 * 1000);

    const custom = loadServerConfig(
      {
        CCP_TRANSCRIPT_RETENTION_DAYS: "7",
        CCP_AUDIT_RETENTION_DAYS: "365",
        CCP_RETENTION_SWEEP_MS: "60000",
      },
      { dataDir: path.join(tmp, "cfg-data") },
    );
    expect(custom.retention).toMatchObject({
      transcriptDays: 7,
      auditDays: 365,
      sweepIntervalMs: 60_000,
    });
  });
});

describe("retention sweep", () => {
  it("removes expired transcripts after 30 days and audit events after 90 days, keeping active sessions", async () => {
    const logDir = path.join(tmp, "data", "logs", "sessions");
    await fs.promises.mkdir(logDir, { recursive: true });
    const makeSession = (name: string, updatedAt: string) => {
      const id = crypto.randomUUID();
      const logPath = path.join(logDir, `${name}.jsonl`);
      fs.writeFileSync(logPath, JSON.stringify({ type: "user_prompt", text: "hi" }) + "\n");
      gateway.store.insertSession({
        id,
        deviceId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        title: name,
        state: "stopped",
        createdAt: updatedAt,
        updatedAt,
        processId: null,
        logPath,
        lastError: null,
      });
      return { id, logPath };
    };

    const oldTranscript = makeSession("old", new Date(T0).toISOString());
    gateway.store.insertAudit(
      {
        actorType: "system",
        actorId: "test",
        action: "old.event",
        resourceType: "test",
        resourceId: "1",
        outcome: "allowed",
        details: {},
      },
      new Date(T0).toISOString(),
    );
    // An event that is recent when the first sweep runs (day 31) and expired at day 91.
    gateway.store.insertAudit(
      {
        actorType: "system",
        actorId: "test",
        action: "mid.event",
        resourceType: "test",
        resourceId: "2",
        outcome: "allowed",
        details: {},
      },
      new Date(T0 + 31 * DAY).toISOString(),
    );
    expect(gateway.store.listAudit(100)).toHaveLength(2);
    expect(fs.existsSync(oldTranscript.logPath)).toBe(true);

    // Day 10: nothing is old enough.
    nowMs = T0 + 10 * DAY;
    expect(gateway.runRetention()).toEqual({
      transcriptsDeleted: 0,
      auditDeleted: 0,
      pairingCodesPurged: 0,
    });
    expect(fs.existsSync(oldTranscript.logPath)).toBe(true);

    // Day 31: transcript from day 0 is older than 30 days; audit events are kept (older than none of 90 days).
    nowMs = T0 + 31 * DAY;
    const at31 = gateway.runRetention();
    expect(at31.transcriptsDeleted).toBe(1);
    expect(at31.auditDeleted).toBe(0);
    expect(fs.existsSync(oldTranscript.logPath)).toBe(false);
    expect(gateway.store.getSession(oldTranscript.id)).not.toBeNull();
    expect(
      gateway.store
        .listAudit(100)
        .map((e) => e.action)
        .sort(),
    ).toEqual(["mid.event", "old.event"]);

    // A transcript updated at day 20 is still kept at day 31.
    const recent = makeSession("recent", new Date(T0 + 20 * DAY).toISOString());
    expect(gateway.runRetention().transcriptsDeleted).toBe(0);
    expect(fs.existsSync(recent.logPath)).toBe(true);

    // Day 91: audit events before day 1 are purged; transcripts from before day 61 are removed.
    nowMs = T0 + 91 * DAY;
    const at91 = gateway.runRetention();
    expect(at91.auditDeleted).toBe(1);
    expect(gateway.store.listAudit(100).map((e) => e.action)).toEqual(["mid.event"]);
    expect(at91.transcriptsDeleted).toBe(1);
    expect(fs.existsSync(recent.logPath)).toBe(false);
  });

  it("skips logs of sessions that are currently active, and purges expired pairing codes", async () => {
    const logDir = path.join(tmp, "data", "logs", "sessions");
    await fs.promises.mkdir(logDir, { recursive: true });
    const id = crypto.randomUUID();
    const logPath = path.join(logDir, "active.jsonl");
    fs.writeFileSync(logPath, "{}\n");
    gateway.store.insertSession({
      id,
      deviceId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      title: "active",
      state: "idle",
      createdAt: new Date(T0).toISOString(),
      updatedAt: new Date(T0).toISOString(),
      processId: null,
      logPath,
      lastError: null,
    });
    // Pretend a runtime is still attached to this session.
    (gateway.sessions as unknown as { runtimes: Map<string, unknown> }).runtimes.set(id, {
      sessionId: id,
    });

    const createdAt = new Date(T0).toISOString();
    gateway.store.createPairingCode(
      crypto.createHash("sha256").update("code-1").digest("hex"),
      createdAt,
      new Date(T0 + 60_000).toISOString(),
      "owner",
    );
    nowMs = T0 + 31 * DAY;
    const res = gateway.runRetention();
    expect(res.transcriptsDeleted).toBe(0);
    expect(fs.existsSync(logPath)).toBe(true);
    expect(res.pairingCodesPurged).toBe(1);
    expect(
      gateway.store.consumePairingCode(
        crypto.createHash("sha256").update("code-1").digest("hex"),
        new Date(nowMs).toISOString(),
      ),
    ).toBe(false);
  });
});
