import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@ccp/logging";
import { createGateway, type Gateway } from "../../apps/server/src/index.js";

const OWNER_TOKEN = "owner-token-that-is-long-enough-123456";

let tmp: string;
let gateway: Gateway;
let nowMs: number;

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function pair(code: string) {
  return postJson(`${gateway.url}/api/pair`, {
    code,
    displayName: "Test Mac",
    platform: "macos",
    agentVersion: "0.1.0",
  });
}

beforeEach(async () => {
  tmp = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-pairing-")),
  );
  nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  gateway = await createGateway(
    {
      dataDir: path.join(tmp, "data"),
      dbPath: path.join(tmp, "data", "metadata.sqlite"),
      ipcSocketPath: path.join(tmp, "data", "ipc.sock"),
      host: "127.0.0.1",
      port: 0,
      ownerToken: OWNER_TOKEN,
      logLevel: "error",
      pairingTtlMs: 600_000,
      clock: () => new Date(nowMs),
      rateLimit: { pairingMaxPerWindow: 5, pairingWindowMs: 60_000 },
    },
    { logger: silentLogger },
  );
  await gateway.listen();
});

afterEach(async () => {
  await gateway.close();
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

describe("pairing and admin API", () => {
  it("serves loopback health without the owner token", async () => {
    const res = await fetch(`${gateway.url}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.devices).toEqual({ total: 0, connected: 0 });
    expect(body.sessions).toEqual({ total: 0, active: 0 });
  });

  it("protects admin endpoints with the owner bearer token", async () => {
    const none = await fetch(`${gateway.url}/api/admin/devices`);
    expect(none.status).toBe(401);
    const wrong = await fetch(`${gateway.url}/api/admin/devices`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`${gateway.url}/api/admin/devices`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).devices).toEqual([]);

    const badTtl = await postJson(
      `${gateway.url}/api/admin/pairing-codes`,
      { ttlSeconds: 2 },
      { authorization: `Bearer ${OWNER_TOKEN}` },
    );
    expect(badTtl.status).toBe(400);
  });

  it("disables admin endpoints when no owner token is configured", async () => {
    const tmp2 = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-noowner-"));
    const gw = await createGateway(
      {
        dataDir: path.join(tmp2, "data"),
        dbPath: ":memory:",
        ipcSocketPath: path.join(tmp2, "data", "ipc.sock"),
        host: "127.0.0.1",
        port: 0,
        ownerToken: null,
        logLevel: "error",
      },
      { logger: silentLogger },
    );
    await gw.listen();
    try {
      const res = await fetch(`${gw.url}/api/admin/pairing-codes`, {
        method: "POST",
        headers: { authorization: "Bearer anything" },
      });
      expect(res.status).toBe(503);
      const created = await gw.createPairingCode(10);
      expect(created.code.length).toBeGreaterThan(8);
    } finally {
      await gw.close();
      await fs.promises.rm(tmp2, { recursive: true, force: true });
    }
  });

  it("issues single-use pairing codes and pairs each device exactly once", async () => {
    const created = await postJson(
      `${gateway.url}/api/admin/pairing-codes`,
      {},
      { authorization: `Bearer ${OWNER_TOKEN}` },
    );
    expect(created.status).toBe(201);
    const code: string = created.body.code;
    expect(typeof code).toBe("string");
    expect(Date.parse(created.body.expiresAt)).toBe(nowMs + 600_000);

    const wrong = await pair("WRONG-CODE-0000");
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("INVALID_PAIRING_CODE");

    const first = await pair(code);
    expect(first.status).toBe(201);
    expect(first.body.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.body.credential.length).toBeGreaterThanOrEqual(32);
    expect(first.body.serverTime).toBe(new Date(nowMs).toISOString());

    // The same code cannot be used twice.
    const replay = await pair(code);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("INVALID_PAIRING_CODE");

    // Neither the raw pairing code nor the device credential is stored.
    const device = gateway.store.getDevice(first.body.deviceId)!;
    expect(device.revokedAt).toBeNull();
    expect(device.displayName).toBe("Test Mac");
    expect(device.platform).toBe("macos");
    expect(JSON.stringify(device)).not.toContain(first.body.credential);
    expect(device.credentialHash).toMatch(/^[0-9a-f]{64}$/);
    const codes = gateway.store.findPairingCodeByHash?.("anything") ?? null;
    expect(codes).toBeNull();
    expect(JSON.stringify(gateway.store.listAudit(100))).not.toContain(code);
    expect(JSON.stringify(gateway.store.listAudit(100))).not.toContain(first.body.credential);
  });

  it("rejects expired pairing codes", async () => {
    const created = await postJson(
      `${gateway.url}/api/admin/pairing-codes`,
      { ttlSeconds: 10 },
      { authorization: `Bearer ${OWNER_TOKEN}` },
    );
    expect(created.status).toBe(201);
    expect(Date.parse(created.body.expiresAt)).toBe(nowMs + 10_000);
    nowMs += 10_001;
    const res = await pair(created.body.code);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("INVALID_PAIRING_CODE");
  });

  it("rate limits pairing attempts per client IP", async () => {
    const codes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const created = await postJson(
        `${gateway.url}/api/admin/pairing-codes`,
        {},
        { authorization: `Bearer ${OWNER_TOKEN}` },
      );
      codes.push(created.body.code);
    }
    // 5 allowed attempts in the window.
    for (let i = 0; i < 4; i++) {
      expect((await pair(`BAD-CODE-000${i}`)).status).toBe(401);
    }
    expect((await pair(codes[0]!)).status).toBe(201);
    // 6th attempt is limited, even with a valid unused code.
    const limited = await pair(codes[1]!);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");

    // After the window passes, pairing works again.
    nowMs += 60_001;
    expect((await pair(codes[1]!)).status).toBe(201);
  });

  it("records audit events for pairing without leaking secrets", async () => {
    const created = await postJson(
      `${gateway.url}/api/admin/pairing-codes`,
      {},
      { authorization: `Bearer ${OWNER_TOKEN}` },
    );
    const rejected = await pair("NOT-A-REAL-CODE");
    expect(rejected.status).toBe(401);
    const paired = await pair(created.body.code);
    expect(paired.status).toBe(201);
    const audit = gateway.store.listAudit(100);
    const actions = audit.map((a) => `${a.action}:${a.outcome}`);
    expect(actions).toContain("pairing_code.create:allowed");
    expect(actions).toContain("pairing.consume:allowed");
    expect(actions).toContain("pairing.consume:denied");
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(created.body.code);
    expect(serialized).not.toContain(paired.body.credential);
    expect(serialized).not.toContain(OWNER_TOKEN);
  });
});
