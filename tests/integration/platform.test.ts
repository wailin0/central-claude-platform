import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_MCP_TOOLS } from "@ccp/shared-types";
import { silentLogger } from "@ccp/logging";
import { createGateway, type Gateway } from "../../apps/server/src/index.js";
import { LocalAgent } from "../../apps/local-agent/src/index.js";
import { FileCredentialStore } from "../../apps/local-agent/src/credentials.js";
import { HttpIpcClient } from "../../apps/mcp-bridge/src/ipc.js";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const bridgeEntry = path.join(projectRoot, "apps", "mcp-bridge", "dist", "main.js");
const OWNER_TOKEN = "owner-token-integration-test-1234567890";
const uuid = () => crypto.randomUUID();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(
  label: string,
  fn: () => T | Promise<T> | undefined | null | false,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${label}${lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : ""}`,
      );
    }
    await sleep(10);
  }
}

type WireMessage = {
  protocolVersion: number;
  messageId: string;
  correlationId?: string;
  type: string;
  sentAt: string;
  payload: any;
};

/** A raw protocol WebSocket used for negative/edge-case tests (throwaway devices only). */
class RawSocket {
  messages: WireMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private cursor = 0;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      try {
        this.messages.push(JSON.parse(data.toString()) as WireMessage);
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }

  envelope(type: string, payload: unknown, correlationId?: string): WireMessage {
    return {
      protocolVersion: 1,
      messageId: uuid(),
      ...(correlationId ? { correlationId } : {}),
      type,
      sentAt: new Date().toISOString(),
      payload,
    };
  }

  async waitFor(
    label: string,
    predicate: (m: WireMessage) => boolean,
    opts: { from?: number; timeoutMs?: number } = {},
  ): Promise<WireMessage> {
    let index = opts.from ?? this.cursor;
    const deadline = Date.now() + (opts.timeoutMs ?? 8000);
    for (;;) {
      while (index < this.messages.length) {
        const msg = this.messages[index]!;
        index++;
        if (predicate(msg)) {
          this.cursor = index;
          return msg;
        }
      }
      if (Date.now() > deadline) {
        const seen = this.messages
          .map((m) => `${m.type}${m.correlationId ? `#${m.correlationId.slice(0, 6)}` : ""}`)
          .join(", ");
        throw new Error(`Timed out waiting for ${label}. Seen messages: [${seen}]`);
      }
      await sleep(10);
    }
  }
}

function connectWs(
  url: string,
  headers: Record<string, string>,
): Promise<{ ws: WebSocket; status?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 5000 });
    let settled = false;
    ws.once("open", () => {
      if (!settled) {
        settled = true;
        resolve({ ws });
      }
    });
    ws.once("unexpected-response", (_req, res) => {
      if (!settled) {
        settled = true;
        res.resume();
        resolve({ ws, status: res.statusCode });
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

type SseEvent = { type: string; data: any };

let tmp: string;
let wsDir: string;
let dataDir: string;
let ipcSocketPath: string;
let gateway: Gateway;
let agent: LocalAgent;
let ipcBase: string;
let ipcToken: string;
let deviceId: string;
let credential: string;
let workspaceId: string;
let sessionId: string;
let mcp: Client;
let mcpTransport: StdioClientTransport;
let mcpEnv: Record<string, string>;
const sseEvents: SseEvent[] = [];
let sseAbort: AbortController | null = null;

async function ipc(
  method: string,
  apiPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${ipcBase}${apiPath}`, {
    method,
    headers: {
      "x-agent-token": ipcToken,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

/** Sends a control request from the "extension" through the local agent IPC. */
async function agentControl<T = any>(
  type: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const res = await ipc("POST", "/api/request", { type, payload });
  if (res.status !== 200 || res.json?.ok !== true) {
    throw new Error(
      `${type} failed (${res.status}): ${res.json?.error?.code} ${res.json?.error?.message}`,
    );
  }
  return res.json.result as T;
}

async function mcpCall(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; payload: any }> {
  const res = (await mcp.callTool({ name, arguments: args }, undefined, {
    timeout: 40_000,
  })) as any;
  const text = res?.content?.[0]?.text ?? "";
  let payload: any = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  const isError = res?.isError === true || payload?.error !== undefined;
  return { isError, payload };
}

async function readFileViaMcp(file: string) {
  const read = await mcpCall("file_read", { path: file });
  expect(read.isError).toBe(false);
  return read.payload as {
    content: string;
    sha256: string;
    path: string;
    size: number;
    modifiedAt: string;
    workspaceId: string;
  };
}

/** Creates a paired device through the real admin/pair HTTP API (no local agent attached). */
async function pairRogueDevice(): Promise<{ deviceId: string; credential: string }> {
  const created = await fetch(`${gateway.url}/api/admin/pairing-codes`, {
    method: "POST",
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(created.status).toBe(201);
  const { code } = (await created.json()) as { code: string };
  const res = await fetch(`${gateway.url}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      displayName: "Rogue Device",
      platform: "macos",
      agentVersion: "0.9.9",
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceId: string; credential: string };
}

async function openRogueSocket(): Promise<{
  sock: RawSocket;
  deviceId: string;
  credential: string;
}> {
  const dev = await pairRogueDevice();
  const conn = await connectWs(gateway.wsUrl, {
    authorization: `Bearer ${dev.credential}`,
    "x-device-id": dev.deviceId,
  });
  expect(conn.status).toBeUndefined();
  const sock = new RawSocket(conn.ws);
  sock.send(
    sock.envelope("device.hello", {
      deviceId: dev.deviceId,
      platform: "macos",
      agentVersion: "0.9.9",
      hostname: "rogue-host",
    }),
  );
  await sock.waitFor("rogue welcome", (m) => m.type === "server.welcome");
  return { sock, ...dev };
}

function isSessionEvent(e: SseEvent, sid?: string): boolean {
  return (
    e.type === "session" &&
    e.data?.type === "session.event" &&
    (!sid || e.data.payload?.sessionId === sid)
  );
}

function waitForSse<T>(
  label: string,
  fn: (e: SseEvent) => T | false | null | undefined,
  from = 0,
  timeoutMs = 8000,
): Promise<T> {
  return waitFor(
    label,
    () => {
      for (let i = from; i < sseEvents.length; i++) {
        const hit = fn(sseEvents[i]!);
        if (hit) return hit;
      }
      return undefined;
    },
    timeoutMs,
  );
}

async function startSse(): Promise<void> {
  sseAbort = new AbortController();
  const res = await fetch(`${ipcBase}/api/events`, {
    headers: { "x-agent-token": ipcToken },
    signal: sseAbort.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let type = "message";
          let data = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) type = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (!data) continue;
          try {
            sseEvents.push({ type, data: JSON.parse(data) });
          } catch {
            /* ignore malformed frame */
          }
        }
      }
    } catch {
      /* aborted during cleanup */
    }
  })();
}

async function waitForApproval(kind: "patch" | "task"): Promise<any> {
  return waitFor(`${kind} approval request`, async () => {
    const res = await ipc("GET", "/api/approvals");
    return (res.json.approvals as any[]).find((a) => a.kind === kind && a.state === "pending");
  });
}

beforeAll(async () => {
  tmp = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-platform-")),
  );
  wsDir = path.join(tmp, "project");
  dataDir = path.join(tmp, "server-data");
  // Unix domain socket paths are limited to ~104 bytes on macOS, so keep it short.
  ipcSocketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\ccp-it-test"
      : `/tmp/ccp-it-${process.pid}-${crypto.randomBytes(4).toString("hex")}.sock`;
  await fs.promises.mkdir(path.join(wsDir, "src"), { recursive: true });
  await fs.promises.mkdir(path.join(wsDir, "node_modules", "pkg"), { recursive: true });
  await fs.promises.writeFile(
    path.join(wsDir, "README.md"),
    "# Demo Project\nhello world\nThis is a test fixture.\n",
  );
  await fs.promises.writeFile(
    path.join(wsDir, "src", "app.ts"),
    "export const greeting = 'hello';\nexport const answer = 42;\n",
  );
  await fs.promises.writeFile(path.join(wsDir, ".env"), "API_KEY=super-secret-value\n");
  await fs.promises.writeFile(
    path.join(wsDir, "node_modules", "pkg", "index.js"),
    "module.exports = 'hello';\n",
  );

  gateway = await createGateway(
    {
      dataDir,
      dbPath: path.join(dataDir, "metadata.sqlite"),
      ipcSocketPath,
      host: "127.0.0.1",
      port: 0,
      ownerToken: OWNER_TOKEN,
      logLevel: "error",
      heartbeatIntervalMs: 500,
      missedHeartbeatThreshold: 20,
      claude: {
        bin: "claude",
        mock: true,
        disableBuiltinTools: true,
        extraArgs: [],
        mcpBridgeEntry: bridgeEntry,
      },
      limits: {
        maxMessageBytes: 1024 * 1024,
        defaultRequestTimeoutMs: 6000,
        approvalTimeoutMs: 40_000,
        taskRunMaxMs: 20_000,
        maxPendingPerDevice: 64,
        bodyBytes: 2 * 1024 * 1024,
      },
    },
    { logger: silentLogger },
  );
  await gateway.listen();

  const agentHome = path.join(tmp, "agent-home");
  agent = new LocalAgent({
    env: {},
    config: {
      homeDir: agentHome,
      ipc: { port: 0 },
      autoConnect: false,
      credentialStore: "file",
      reconnect: { baseMs: 40, maxMs: 160, jitterRatio: 0 },
      logLevel: "error",
    },
    credentialStore: new FileCredentialStore(path.join(agentHome, "credentials")),
    logger: silentLogger,
  });
  await agent.start();
  ipcBase = `http://127.0.0.1:${agent.ipcPort}`;
  ipcToken = agent.ipcToken!;

  // Pair through the real admin API + local IPC.
  const codeRes = await fetch(`${gateway.url}/api/admin/pairing-codes`, {
    method: "POST",
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(codeRes.status).toBe(201);
  const { code } = (await codeRes.json()) as { code: string };
  const paired = await ipc("POST", "/api/pair", {
    vpsUrl: gateway.url,
    code,
    displayName: "Integration Mac",
  });
  expect(paired.status).toBe(200);
  expect(paired.json.ok).toBe(true);
  deviceId = paired.json.deviceId;
  expect(paired.json.deviceName).toBe("Integration Mac");
  credential = (await agent.credentialStore.get(deviceId)) ?? "";
  expect(credential.length).toBeGreaterThan(20);

  await waitFor("agent connected", () => agent.getConnectionStatus().state === "connected");
  await waitFor("gateway sees device ready", () => gateway.registry.isReady(deviceId));

  const reg = await ipc("POST", "/api/workspaces", { path: wsDir, displayName: "Fixture Project" });
  expect(reg.status).toBe(201);
  workspaceId = reg.json.workspace.workspaceId;
  await waitFor(
    "workspace registered on VPS",
    () => gateway.store.getWorkspace(workspaceId)?.enabled === true,
  );

  // Allowlisted tasks for this workspace (added in memory for the test).
  const localWs = agent.registry.get(workspaceId)!;
  localWs.tasks.push({
    id: "echo-ok",
    label: "Echo OK",
    command: process.execPath,
    args: ["-e", "console.log('approved-task-ran')"],
    mayModifyFiles: false,
    timeoutMs: 10_000,
    expectedSideEffects: "Prints one line to stdout; no files modified.",
  });
  localWs.tasks.push({
    id: "hang",
    label: "Hang",
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)"],
    mayModifyFiles: false,
    timeoutMs: 700,
    expectedSideEffects: "Sleeps until timeout.",
  });

  const created = await agentControl("session.create", {
    workspaceId,
    title: "Integration Session",
  });
  sessionId = created.id;
  expect(created.state).toBe("idle");
  expect(created.workspaceId).toBe(workspaceId);

  // Start the real MCP bridge over stdio with the session-scoped config the server wrote.
  const mcpConfigPath = path.join(dataDir, "sessions", sessionId, "session-mcp.json");
  const mcpConfig = JSON.parse(await fs.promises.readFile(mcpConfigPath, "utf8"));
  mcpEnv = mcpConfig.mcpServers["local-workspace"].env;
  expect(mcpEnv.CCP_SESSION_ID).toBe(sessionId);
  expect(mcpEnv.CCP_BRIDGE_TOKEN).toMatch(/^[0-9a-f]{48}$/);
  mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [bridgeEntry],
    env: { PATH: process.env.PATH ?? "", ...mcpEnv },
    stderr: "ignore",
  });
  mcp = new Client({ name: "ccp-integration-test", version: "0.1.0" });
  await mcp.connect(mcpTransport);

  await startSse();
  await waitForSse("initial SSE snapshot", (e) => e.type === "snapshot");
});

afterAll(async () => {
  sseAbort?.abort();
  try {
    await mcp?.close();
  } catch {
    /* ignore */
  }
  try {
    await agent?.stop();
  } catch {
    /* ignore */
  }
  try {
    await gateway?.close();
  } catch {
    /* ignore */
  }
  if (process.platform !== "win32" && ipcSocketPath)
    await fs.promises.rm(ipcSocketPath, { force: true });
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

describe("local agent IPC and pairing state", () => {
  it("binds loopback only and requires the per-installation token, host and no browser origin", async () => {
    const noToken = await fetch(`${ipcBase}/api/status`);
    expect(noToken.status).toBe(401);
    const wrongToken = await fetch(`${ipcBase}/api/status`, {
      headers: { "x-agent-token": "wrong" },
    });
    expect(wrongToken.status).toBe(401);

    const origin = await ipc("GET", "/api/status", undefined, { origin: "https://evil.example" });
    expect(origin.status).toBe(403);
    expect(origin.json.error.code).toBe("FORBIDDEN_ORIGIN");

    const badHost = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: agent.ipcPort!,
          path: "/api/status",
          headers: { host: "evil.example", "x-agent-token": ipcToken },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHost).toBe(403);

    const status = await ipc("GET", "/api/status");
    expect(status.status).toBe(200);
    expect(status.json.paired).toBe(true);
    expect(status.json.connected).toBe(true);
    expect(status.json.deviceId).toBe(deviceId);
    expect(status.json.vpsUrl).toBe(gateway.url);
    expect(status.json.workspaces).toHaveLength(1);
    expect(status.json.workspaces[0]).toMatchObject({
      workspaceId,
      displayName: "Fixture Project",
      canonicalLocalPath: wsDir,
    });

    const badRequest = await ipc("POST", "/api/request", { type: "shell.exec", payload: {} });
    expect(badRequest.status).toBe(400);
    const decideUnknown = await ipc("POST", `/api/approvals/${uuid()}/decide`, {
      decision: "approve",
    });
    expect(decideUnknown.status).toBe(404);
    expect(decideUnknown.json.error.code).toBe("APPROVAL_NOT_FOUND");
  });

  it("stored credential hash is device-bound and the raw credential is not on the VPS", () => {
    const device = gateway.store.getDevice(deviceId)!;
    expect(device.credentialHash).not.toBe(credential);
    expect(device.credentialHash).toBe(
      crypto.createHash("sha256").update(credential).digest("hex"),
    );
    expect(JSON.stringify(device)).not.toContain(credential);
    expect(fs.statSync(path.join(tmp, "agent-home", "ipc-token")).mode & 0o777).toBe(0o600);
    expect(
      fs.statSync(path.join(tmp, "agent-home", "credentials", `${deviceId}.credential`)).mode &
        0o777,
    ).toBe(0o600);
  });

  it("streams an initial snapshot over authenticated SSE without exposing secrets", async () => {
    const unauth = await fetch(`${ipcBase}/api/events`);
    expect(unauth.status).toBe(401);
    unauth.body?.cancel();

    const snap = await waitForSse("initial snapshot", (e) => e.type === "snapshot" && e.data);
    expect(snap).toMatchObject({ paired: true, connected: true, deviceId, pendingApprovals: 0 });
    expect(snap.workspaces).toHaveLength(1);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain(credential);
    expect(serialized).not.toContain(ipcToken);
  });
});

describe("WebSocket authentication and message validation", () => {
  it("rejects missing, malformed and unknown device credentials during the upgrade", async () => {
    const none = await connectWs(gateway.wsUrl, {});
    expect(none.status).toBe(401);
    none.ws.terminate();

    const wrong = await connectWs(gateway.wsUrl, {
      authorization: "Bearer not-the-credential",
      "x-device-id": deviceId,
    });
    expect(wrong.status).toBe(401);
    wrong.ws.terminate();

    const unknownDevice = await connectWs(gateway.wsUrl, {
      authorization: `Bearer ${credential}`,
      "x-device-id": uuid(),
    });
    expect(unknownDevice.status).toBe(401);
    unknownDevice.ws.terminate();
  });

  it("requires device.hello before anything else (close 4002)", async () => {
    const { sock } = await openRogueSocket();
    // A fresh socket that skips hello must be closed with 4002.
    const dev = await pairRogueDevice();
    const conn = await connectWs(gateway.wsUrl, {
      authorization: `Bearer ${dev.credential}`,
      "x-device-id": dev.deviceId,
    });
    expect(conn.status).toBeUndefined();
    const rogue = new RawSocket(conn.ws);
    rogue.send(rogue.envelope("device.heartbeat", { activeOperations: 0 }));
    const closed = await waitFor("rogue close", () => rogue.closed);
    expect(closed.code).toBe(4002);
    sock.ws.close();
  });

  it("reports invalid/correlated/schema/oversized/binary messages to a connected device", async () => {
    const { sock } = await openRogueSocket();

    // Missing correlationId on a correlated message type.
    let mark = sock.messages.length;
    sock.send(sock.envelope("agent.response", { ok: true, result: {} }));
    const corrErr = await sock.waitFor(
      "correlation error",
      (m) => m.type === "server.error" && m.payload.code === "INVALID_MESSAGE",
      { from: mark },
    );
    expect(corrErr.payload.message).toMatch(/correlationId/);

    // Schema violation.
    mark = sock.messages.length;
    sock.send(sock.envelope("device.heartbeat", { activeOperations: "many" }));
    await sock.waitFor(
      "schema error",
      (m) => m.type === "server.error" && m.payload.code === "INVALID_MESSAGE",
      { from: mark },
    );

    // Binary frames are rejected.
    mark = sock.messages.length;
    sock.ws.send(Buffer.from([1, 2, 3]));
    await sock.waitFor(
      "binary error",
      (m) => m.type === "server.error" && m.payload.code === "INVALID_MESSAGE",
      { from: mark },
    );

    // Extra/unknown fields are rejected (strict schemas).
    mark = sock.messages.length;
    sock.send(sock.envelope("device.heartbeat", { activeOperations: 0, activeOperations2: 1 }));
    await sock.waitFor(
      "strict schema error",
      (m) => m.type === "server.error" && m.payload.code === "INVALID_MESSAGE",
      { from: mark },
    );

    // Unknown correlation ID on an agent.response is dropped silently and the socket stays usable.
    mark = sock.messages.length;
    sock.send(sock.envelope("agent.response", { ok: true, result: { late: true } }, uuid()));
    // A correlated control request still gets its own response with the matching correlationId.
    const correlationId = uuid();
    sock.send(sock.envelope("session.list", {}, correlationId));
    const listed = await sock.waitFor(
      "session.list response",
      (m) => m.type === "control.response" && m.correlationId === correlationId,
      { from: mark },
    );
    expect(listed.payload).toEqual({ ok: true, result: [] });
    expect(sock.messages.slice(mark).filter((m) => m.type === "server.error")).toEqual([]);

    // Frames larger than the configured maximum are rejected at the WebSocket layer (close 1009).
    const huge = sock.envelope("device.heartbeat", { activeOperations: 0 });
    sock.send({ ...huge, padding: "x".repeat(1024 * 1024 + 64) });
    const closed = await waitFor("oversize close", () => sock.closed);
    expect(closed.code).toBe(1009);
  });

  it("routes agent.request with correlation IDs, times out unanswered operations, and ignores late responses", async () => {
    const { sock, deviceId: rogueDeviceId } = await openRogueSocket();
    const mark = sock.messages.length;
    const pending = gateway.registry.requestDevice(
      rogueDeviceId,
      { op: "workspace.info", workspaceId },
      120,
      { workspaceId },
    );
    const req = await sock.waitFor("agent.request", (m) => m.type === "agent.request", {
      from: mark,
    });
    expect(req.correlationId).toBeTruthy();
    expect(req.payload.operation).toEqual({ op: "workspace.info", workspaceId });

    await expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });
    // The gateway tells the device to cancel the timed-out operation.
    const cancel = await sock.waitFor("agent.cancel", (m) => m.type === "agent.cancel", {
      from: mark,
    });
    expect(cancel.payload.requestId).toBe(req.correlationId);
    expect(gateway.registry.pendingCount()).toBe(0);

    // A late response with that correlation ID is ignored without breaking the socket.
    const mark2 = sock.messages.length;
    sock.send(
      sock.envelope("agent.response", { ok: true, result: { late: true } }, req.correlationId),
    );
    const correlationId = uuid();
    sock.send(sock.envelope("session.list", {}, correlationId));
    const listed = await sock.waitFor(
      "session.list after late response",
      (m) => m.type === "control.response" && m.correlationId === correlationId,
      { from: mark2 },
    );
    expect(listed.payload).toEqual({ ok: true, result: [] });
    sock.ws.close();
  });

  it("enforces session ownership per device: another device cannot read or stop this session", async () => {
    const { sock } = await openRogueSocket();
    const historyCorr = uuid();
    sock.send(sock.envelope("session.history", { sessionId, limit: 10 }, historyCorr));
    const historyRes = await sock.waitFor(
      "foreign history response",
      (m) => m.type === "control.response" && m.correlationId === historyCorr,
    );
    expect(historyRes.payload.ok).toBe(false);
    expect(historyRes.payload.error.code).toBe("SESSION_NOT_FOUND");

    const stopCorr = uuid();
    sock.send(sock.envelope("session.stop", { sessionId }, stopCorr));
    const stopRes = await sock.waitFor(
      "foreign stop response",
      (m) => m.type === "control.response" && m.correlationId === stopCorr,
    );
    expect(stopRes.payload.ok).toBe(false);
    expect(stopRes.payload.error.code).toBe("SESSION_NOT_FOUND");
    // The real session is still alive.
    expect(gateway.store.getSession(sessionId)?.state).toBe("idle");
    sock.ws.close();
  });
});

describe("MCP bridge tools against the local workspace", () => {
  it("lists the nine session-scoped tools with read-only/destructive annotations", async () => {
    const listed = await mcp.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([...DEFAULT_MCP_TOOLS].sort());
    const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
    expect(byName.file_read!.annotations?.readOnlyHint).toBe(true);
    expect(byName.file_apply_patch!.annotations?.destructiveHint).toBe(true);
    expect(byName.task_run_approved!.annotations?.destructiveHint).toBe(true);
    // workspaceId is not part of the model-facing schema.
    expect(byName.file_read!.inputSchema.properties).not.toHaveProperty("workspaceId");
    expect(JSON.stringify(listed.tools)).not.toContain(mcpEnv.CCP_BRIDGE_TOKEN);
  });

  it("reads, lists and searches files through the VPS while excluding sensitive paths", async () => {
    const info = await mcpCall("workspace_info");
    expect(info.isError).toBe(false);
    expect(info.payload.workspaceId).toBe(workspaceId);
    expect(info.payload.displayName).toBe("Fixture Project");
    expect(info.payload.tasks.map((t: any) => t.taskId)).toContain("echo-ok");

    const read = await readFileViaMcp("src/app.ts");
    expect(read.path).toBe("src/app.ts");
    expect(read.content).toContain("export const answer = 42;");
    expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.size).toBe(Buffer.byteLength(read.content));

    const listed = await mcpCall("workspace_list_files", { maxDepth: 4 });
    expect(listed.isError).toBe(false);
    const listedPaths = listed.payload.entries.map((e: any) => e.path);
    expect(listedPaths).toContain("README.md");
    expect(listedPaths).toContain("src/app.ts");
    expect(listedPaths).not.toContain(".env");
    expect(listedPaths.some((p: string) => p.startsWith("node_modules"))).toBe(false);

    const search = await mcpCall("file_search", { query: "hello" });
    expect(search.isError).toBe(false);
    const searchPaths = search.payload.matches.map((m: any) => m.path);
    expect(searchPaths).toContain("README.md");
    expect(searchPaths).toContain("src/app.ts");
    expect(searchPaths).not.toContain(".env");
    expect(searchPaths).not.toContain("node_modules/pkg/index.js");

    const excluded = await mcpCall("file_read", { path: ".env" });
    expect(excluded.isError).toBe(true);
    expect(excluded.payload.error.code).toBe("EXCLUDED_PATH");

    const traversal = await mcpCall("file_read", { path: "../server-data/metadata.sqlite" });
    expect(traversal.isError).toBe(true);
    expect(traversal.payload.error.code).toBe("PATH_TRAVERSAL");

    const absolute = await mcpCall("file_read", { path: "/etc/passwd" });
    expect(absolute.isError).toBe(true);
    expect(absolute.payload.error.code).toBe("ABSOLUTE_PATH");

    const missing = await mcpCall("file_read", { path: "does-not-exist.txt" });
    expect(missing.isError).toBe(true);
    expect(missing.payload.error.code).toBe("NOT_FOUND");
  });

  it("rejects model attempts to inject workspaceId and rejects bad bridge credentials", async () => {
    const direct = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId,
      bridgeToken: mcpEnv.CCP_BRIDGE_TOKEN,
    });
    const injected = await direct.callTool("file_read", { path: "README.md", workspaceId: uuid() });
    expect(injected.ok).toBe(false);
    if (!injected.ok) expect(injected.error.code).toBe("INVALID_ARGUMENTS");

    const otherWorkspace = await direct.callTool("workspace_info", { workspaceId: uuid() });
    expect(otherWorkspace.ok).toBe(false);
    if (!otherWorkspace.ok) expect(otherWorkspace.error.code).toBe("INVALID_ARGUMENTS");

    const badToken = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId,
      bridgeToken: "0".repeat(48),
    });
    const denied = await badToken.callTool("file_read", { path: "README.md" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("BRIDGE_UNAUTHORIZED");

    const otherSession = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId: uuid(),
      bridgeToken: mcpEnv.CCP_BRIDGE_TOKEN,
    });
    const denied2 = await otherSession.callTool("workspace_info", {});
    expect(denied2.ok).toBe(false);
    if (!denied2.ok) expect(denied2.error.code).toBe("BRIDGE_UNAUTHORIZED");

    // The server never trusts a workspace/device chosen by the client: tool not in the session allowlist fails.
    const ctx = { sessionId, deviceId, workspaceId, allowedTools: new Set(["workspace_info"]) };
    await expect(
      gateway.executeTool(ctx, "file_read", { path: "README.md" }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_ALLOWED" });
  });

  it("refuses Git operations cleanly when the workspace is not a repository", async () => {
    const status = await mcpCall("git_status");
    expect(status.isError).toBe(true);
    expect(status.payload.error.code).toBe("NOT_A_GIT_REPOSITORY");
  });
});

describe("patch proposals with local user approval", () => {
  it("proposes without modifying, applies atomically after approval, and cannot be reused", async () => {
    const before = await readFileViaMcp("README.md");
    const proposed = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: before.sha256,
      edits: [{ oldText: "hello world", newText: "hello approved via bridge" }],
    });
    expect(proposed.isError).toBe(false);
    const proposalId = proposed.payload.proposalId as string;
    expect(proposalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(proposed.payload.diff).toContain("-hello world");
    expect(proposed.payload.diff).toContain("+hello approved via bridge");
    // Nothing was written yet.
    expect(await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8")).toContain(
      "hello world",
    );

    const applying = mcpCall("file_apply_patch", { proposalId });
    const approval = await waitForApproval("patch");
    expect(approval.workspaceId).toBe(workspaceId);
    expect(approval.patch.path).toBe("README.md");
    expect(approval.patch.diff).toContain("+hello approved via bridge");
    expect(await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8")).toContain(
      "hello world",
    );

    const decided = await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, {
      decision: "approve",
    });
    expect(decided.status).toBe(200);
    expect(decided.json.approval.state).toBe("approved");
    // The approval decision is also pushed to SSE subscribers.
    await waitForSse(
      "approval SSE event with approved state",
      (e) =>
        e.type === "approval" &&
        e.data.some((a: any) => a.approvalId === approval.approvalId && a.state === "approved"),
    );

    const applied = await applying;
    expect(applied.isError).toBe(false);
    expect(applied.payload).toMatchObject({ applied: true, proposalId, path: "README.md" });
    expect(applied.payload.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8")).toContain(
      "hello approved via bridge",
    );

    // Re-applying the same proposal is refused.
    const reuse = await mcpCall("file_apply_patch", { proposalId });
    expect(reuse.isError).toBe(true);
    expect(reuse.payload.error.code).toBe("PROPOSAL_ALREADY_USED");

    // Deciding the same approval twice is refused.
    const again = await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, {
      decision: "approve",
    });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("APPROVAL_ALREADY_DECIDED");

    // The approval decision is visible in the local snapshot.
    const snapshot = await ipc("GET", "/api/snapshot");
    expect(
      snapshot.json.approvals.find((a: any) => a.approvalId === approval.approvalId)?.state,
    ).toBe("approved");
  });

  it("does not modify the file when the user denies the patch", async () => {
    const before = await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8");
    const read = await readFileViaMcp("README.md");
    const proposed = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: read.sha256,
      edits: [{ oldText: "hello approved via bridge", newText: "hello denied" }],
    });
    expect(proposed.isError).toBe(false);
    const applying = mcpCall("file_apply_patch", { proposalId: proposed.payload.proposalId });
    const approval = await waitForApproval("patch");
    const denied = await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, {
      decision: "deny",
      reason: "not this time",
    });
    expect(denied.status).toBe(200);
    const result = await applying;
    expect(result.isError).toBe(true);
    expect(result.payload.error.code).toBe("APPROVAL_DENIED");
    expect(result.payload.error.message).toContain("not this time");
    expect(await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8")).toBe(before);
  });

  it("rejects stale hashes and files changed between proposal and application", async () => {
    const current = await readFileViaMcp("README.md");
    const stale = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: "0".repeat(64),
      edits: [{ oldText: "hello", newText: "HELLO" }],
    });
    expect(stale.isError).toBe(true);
    expect(stale.payload.error.code).toBe("PATCH_CONFLICT");

    const ambiguous = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: current.sha256,
      edits: [{ oldText: "e", newText: "E" }],
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.payload.error.code).toBe("EDIT_AMBIGUOUS");

    const missing = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: current.sha256,
      edits: [{ oldText: "text that is not there", newText: "x" }],
    });
    expect(missing.isError).toBe(true);
    expect(missing.payload.error.code).toBe("EDIT_NOT_FOUND");

    // Change the file on disk after the proposal: apply must fail with PATCH_CONFLICT and not write.
    const proposed = await mcpCall("file_propose_patch", {
      path: "README.md",
      expectedHash: current.sha256,
      edits: [{ oldText: "hello approved via bridge", newText: "hello conflicted" }],
    });
    expect(proposed.isError).toBe(false);
    const external = current.content.replace(
      "This is a test fixture.",
      "Edited outside the platform.",
    );
    await fs.promises.writeFile(path.join(wsDir, "README.md"), external);
    const conflict = await mcpCall("file_apply_patch", { proposalId: proposed.payload.proposalId });
    expect(conflict.isError).toBe(true);
    expect(conflict.payload.error.code).toBe("PATCH_CONFLICT");
    expect(await fs.promises.readFile(path.join(wsDir, "README.md"), "utf8")).toBe(external);
    // No approval prompt was left pending for the conflicted patch.
    const approvals = await ipc("GET", "/api/approvals");
    expect(approvals.json.pending).toBe(0);
  });
});

describe("allowlisted task runner with local approval", () => {
  it("runs an allowlisted task only after approval and returns bounded output", async () => {
    const running = mcpCall("task_run_approved", { taskId: "echo-ok" });
    const approval = await waitForApproval("task");
    expect(approval.task.command).toBe(process.execPath);
    expect(approval.task.args).toEqual(["-e", "console.log('approved-task-ran')"]);
    expect(approval.task.cwdLabel).toBe(wsDir);
    expect(approval.summary).toContain("approved-task-ran");

    const decided = await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, {
      decision: "approve",
    });
    expect(decided.status).toBe(200);
    const result = await running;
    expect(result.isError).toBe(false);
    expect(result.payload).toMatchObject({
      taskId: "echo-ok",
      exitCode: 0,
      timedOut: false,
      cancelled: false,
    });
    expect(result.payload.stdout).toContain("approved-task-ran");
  });

  it("denies tasks on user rejection, unknown tasks and disallowed extra args", async () => {
    const running = mcpCall("task_run_approved", { taskId: "echo-ok" });
    const approval = await waitForApproval("task");
    await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, { decision: "deny" });
    const denied = await running;
    expect(denied.isError).toBe(true);
    expect(denied.payload.error.code).toBe("APPROVAL_DENIED");

    const unknown = await mcpCall("task_run_approved", { taskId: "rm-rf-root" });
    expect(unknown.isError).toBe(true);
    expect(unknown.payload.error.code).toBe("TASK_NOT_ALLOWED");

    const extra = await mcpCall("task_run_approved", { taskId: "echo-ok", args: ["--evil"] });
    expect(extra.isError).toBe(true);
    expect(extra.payload.error.code).toBe("TASK_ARGS_NOT_ALLOWED");
    const approvals = await ipc("GET", "/api/approvals");
    expect(approvals.json.pending).toBe(0);
  });

  it("kills tasks that exceed their configured timeout", async () => {
    const running = mcpCall("task_run_approved", { taskId: "hang" });
    const approval = await waitForApproval("task");
    await ipc("POST", `/api/approvals/${approval.approvalId}/decide`, { decision: "approve" });
    const result = await running;
    expect(result.isError).toBe(false);
    expect(result.payload.timedOut).toBe(true);
    expect(result.payload.exitCode).not.toBe(0);
  });
});

describe("prompt streaming, session history and logs", () => {
  it("streams assistant and result events, returns to idle, and records history/logs", async () => {
    const mark = sseEvents.length;
    const prompt = "Explain what this workspace contains.";
    const accepted = await agentControl("session.prompt", { sessionId, text: prompt });
    expect(accepted).toEqual({ accepted: true });

    const assistantEvent = await waitForSse(
      "assistant session.event over SSE",
      (e) =>
        isSessionEvent(e, sessionId) &&
        e.data.payload.event.type === "assistant" &&
        e.data.payload.event.text.includes("[mock-claude]") &&
        e.data.payload,
      mark,
    );
    expect(assistantEvent.event.text).toContain(String(prompt.length));
    expect(typeof assistantEvent.seq).toBe("number");

    await waitForSse(
      "result session.event over SSE",
      (e) => isSessionEvent(e, sessionId) && e.data.payload.event.type === "result",
      mark,
    );
    await waitFor(
      "session idle after prompt",
      () => gateway.store.getSession(sessionId)?.state === "idle",
    );

    const statuses = sseEvents
      .slice(mark)
      .filter(
        (e) =>
          e.type === "session" &&
          e.data.type === "session.status" &&
          e.data.payload.session.id === sessionId,
      )
      .map((e) => e.data.payload.session.state as string);
    expect(statuses).toContain("running");
    expect(statuses[statuses.length - 1]).toBe("idle");

    const history = await agentControl("session.history", { sessionId, limit: 200 });
    const types = history.events.map((e: any) => e.type);
    expect(types).toContain("user_prompt");
    expect(types).toContain("event");
    expect(types).toContain("lifecycle");
    expect(
      history.events.find((e: any) => e.type === "user_prompt" && e.text === prompt),
    ).toBeTruthy();
    // Sequence numbers in history are strictly increasing.
    const seqs = history.events
      .filter((e: any) => typeof e.seq === "number")
      .map((e: any) => e.seq as number);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!);

    const logs = await agentControl("session.logs", { sessionId, maxBytes: 16384 });
    expect(logs.truncated).toBe(false);
    expect(logs.content).toContain("[mock-claude]");
    expect(JSON.stringify(history)).not.toContain(mcpEnv.CCP_BRIDGE_TOKEN);
    expect(JSON.stringify(logs)).not.toContain(mcpEnv.CCP_BRIDGE_TOKEN);

    // A foreign device/workspace context cannot use this session through the tool layer.
    const ctxForeign = {
      sessionId,
      deviceId: uuid(),
      workspaceId,
      allowedTools: new Set(DEFAULT_MCP_TOOLS),
    };
    await expect(gateway.executeTool(ctxForeign, "workspace_info", {})).rejects.toMatchObject({
      code: "SESSION_CONTEXT_MISMATCH",
    });
  });

  it("stops and resumes a session through control messages", async () => {
    const stopped = await agentControl("session.stop", { sessionId });
    expect(stopped.state).toBe("stopped");
    await waitFor(
      "session stopped",
      () => gateway.store.getSession(sessionId)?.state === "stopped",
    );

    const failedPrompt = await ipc("POST", "/api/request", {
      type: "session.prompt",
      payload: { sessionId, text: "should not reach a process" },
    });
    expect(failedPrompt.status).toBe(409);
    expect(failedPrompt.json.error.code).toBe("SESSION_NOT_RUNNING");

    // Stopping removes the session runtime dir (and the old bridge token).
    expect(fs.existsSync(path.join(dataDir, "sessions", sessionId, "session-mcp.json"))).toBe(
      false,
    );
    const oldBridge = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId,
      bridgeToken: mcpEnv.CCP_BRIDGE_TOKEN,
    });
    const stale = await oldBridge.callTool("workspace_info", {});
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("BRIDGE_UNAUTHORIZED");

    const resumed = await agentControl("session.resume", { sessionId });
    expect(["idle", "creating"]).toContain(resumed.state);
    await waitFor(
      "session resumed idle",
      () => gateway.store.getSession(sessionId)?.state === "idle",
    );

    // A resumed session gets a fresh bridge token and the old one no longer works.
    const newConfig = JSON.parse(
      await fs.promises.readFile(
        path.join(dataDir, "sessions", sessionId, "session-mcp.json"),
        "utf8",
      ),
    );
    const newEnv = newConfig.mcpServers["local-workspace"].env;
    expect(newEnv.CCP_BRIDGE_TOKEN).not.toBe(mcpEnv.CCP_BRIDGE_TOKEN);
    const stillOld = await oldBridge.callTool("workspace_info", {});
    expect(stillOld.ok).toBe(false);
    mcpEnv = newEnv;

    // The resumed session can accept prompts again.
    const mark = sseEvents.length;
    expect(await agentControl("session.prompt", { sessionId, text: "after resume" })).toEqual({
      accepted: true,
    });
    await waitForSse(
      "result after resume",
      (e) => isSessionEvent(e, sessionId) && e.data.payload.event.type === "result",
      mark,
    );
    await waitFor(
      "idle after resumed prompt",
      () => gateway.store.getSession(sessionId)?.state === "idle",
    );
  });
});

describe("disconnect, reconnect and no automatic replay", () => {
  it("rejects operations while disconnected and does not replay old events after reconnect", async () => {
    await agentControl("session.stop", { sessionId }).catch(() => undefined);
    const created = await agentControl("session.create", { workspaceId, title: "Resume Session" });
    const activeSessionId = created.id as string;
    expect(created.state).toBe("idle");
    const cfg = JSON.parse(
      await fs.promises.readFile(
        path.join(dataDir, "sessions", activeSessionId, "session-mcp.json"),
        "utf8",
      ),
    );
    const bridgeEnv = cfg.mcpServers["local-workspace"].env as Record<string, string>;
    const bridgeClient = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId: activeSessionId,
      bridgeToken: bridgeEnv.CCP_BRIDGE_TOKEN,
    });

    const mark1 = sseEvents.length;
    expect(
      await agentControl("session.prompt", {
        sessionId: activeSessionId,
        text: "first prompt before disconnect",
      }),
    ).toEqual({ accepted: true });
    await waitForSse(
      "first result",
      (e) => isSessionEvent(e, activeSessionId) && e.data.payload.event.type === "result",
      mark1,
    );
    await waitFor(
      "idle before disconnect",
      () => gateway.store.getSession(activeSessionId)?.state === "idle",
    );
    const eventsBefore = sseEvents
      .slice(mark1)
      .filter((e) => isSessionEvent(e, activeSessionId) && e.data.type === "session.event").length;
    expect(eventsBefore).toBeGreaterThanOrEqual(2); // assistant + result (system/init fired during create)

    const online1 = await bridgeClient.callTool("file_read", { path: "README.md" });
    expect(online1.ok).toBe(true);

    agent.disconnect();
    await waitFor("agent disconnected", () => agent.getConnectionStatus().state === "disconnected");
    await waitFor("gateway registry not ready", () => !gateway.registry.isReady(deviceId));

    // Operations fail fast while the local agent is disconnected.
    const offline = await bridgeClient.callTool("file_read", { path: "README.md" });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.error.code).toBe("DEVICE_DISCONNECTED");

    // Channel-level requests are refused while offline.
    const offlineControl = await ipc("POST", "/api/request", { type: "session.list", payload: {} });
    expect(offlineControl.status).toBe(503);
    expect(offlineControl.json.error.code).toBe("NOT_CONNECTED");

    const markReconnect = sseEvents.length;
    agent.connect();
    await waitFor("agent reconnected", () => agent.getConnectionStatus().state === "connected");
    await waitFor("gateway ready after reconnect", () => gateway.registry.isReady(deviceId));

    // No auto-replay: old session events must not be resent after reconnect.
    await sleep(250);
    const replayed = sseEvents
      .slice(markReconnect)
      .filter(
        (e) =>
          (e.type === "session" && e.data.payload?.sessionId === activeSessionId) ||
          e.type === "approval",
      );
    expect(replayed).toEqual([]);

    // New prompts still work after reconnect, with strictly increasing sequence numbers.
    const mark2 = sseEvents.length;
    expect(
      await agentControl("session.prompt", {
        sessionId: activeSessionId,
        text: "second prompt after reconnect",
      }),
    ).toEqual({ accepted: true });
    const secondResult = await waitForSse(
      "second result",
      (e) =>
        isSessionEvent(e, activeSessionId) &&
        e.data.payload.event.type === "result" &&
        e.data.payload,
      mark2,
    );
    expect(secondResult.seq).toBeGreaterThan(eventsBefore);
    const seqs = sseEvents
      .filter((e) => isSessionEvent(e, activeSessionId) && e.data.type === "session.event")
      .map((e) => e.data.payload.seq as number);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!);
    await waitFor(
      "idle after reconnect prompt",
      () => gateway.store.getSession(activeSessionId)?.state === "idle",
    );

    // Bridge keeps working after reconnect.
    const online2 = await bridgeClient.callTool("file_read", { path: "README.md" });
    expect(online2.ok).toBe(true);
  });
});

describe("device revocation", () => {
  it("revokes immediately: closes the socket, deletes the credential, stops sessions and blocks tools", async () => {
    const listedBefore = await fetch(`${gateway.url}/api/admin/devices`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const devices = ((await listedBefore.json()) as any).devices as any[];
    expect(devices.find((d) => d.id === deviceId)?.revokedAt).toBeNull();
    expect(devices.find((d) => d.id === deviceId)?.connected).toBe(true);

    const revocationsBefore = sseEvents.filter((e) => e.type === "revoked").length;
    const revoke = await fetch(`${gateway.url}/api/admin/devices/${deviceId}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as any).revoked).toBe(true);

    // Local agent receives device.revoked, wipes its stored credential and reports revoked over SSE.
    await waitFor("agent revoked state", () => agent.getConnectionStatus().state === "revoked");
    await waitFor(
      "revoked SSE event",
      () => sseEvents.filter((e) => e.type === "revoked").length > revocationsBefore,
    );
    expect(await agent.credentialStore.get(deviceId)).toBeNull();
    const snap = await ipc("GET", "/api/snapshot");
    expect(snap.json.paired).toBe(false);
    expect(snap.json.connected).toBe(false);
    expect(snap.json.deviceId).toBeNull();

    // Sessions for the device are stopped on the VPS.
    await waitFor("sessions stopped", () => {
      const sessions = gateway.store.listSessionsByDevice(deviceId);
      return (
        sessions.length > 0 && sessions.every((s) => s.state === "stopped" || s.state === "failed")
      );
    });

    // Old credential can no longer connect.
    const reconnect = await connectWs(gateway.wsUrl, {
      authorization: `Bearer ${credential}`,
      "x-device-id": deviceId,
    });
    expect(reconnect.status).toBe(401);
    reconnect.ws.terminate();

    // Bridge token for the stopped runtime no longer authenticates.
    const activeSessions = gateway.store.listSessionsByDevice(deviceId);
    for (const s of activeSessions) {
      const cfgPath = path.join(dataDir, "sessions", s.id, "session-mcp.json");
      expect(fs.existsSync(cfgPath)).toBe(false);
    }
    const oldBridge = new HttpIpcClient({
      socketPath: gateway.ipcSocketPath,
      sessionId,
      bridgeToken: mcpEnv.CCP_BRIDGE_TOKEN,
    });
    const res = await oldBridge.callTool("workspace_info", {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("BRIDGE_UNAUTHORIZED");

    // Audit log records the revocation and never contains the raw credential.
    const auditRes = await fetch(`${gateway.url}/api/admin/audit?limit=500`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const audit = ((await auditRes.json()) as any).events as any[];
    expect(
      audit.some(
        (e) => e.action === "device.revoke" && e.resourceId === deviceId && e.outcome === "allowed",
      ),
    ).toBe(true);
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(credential);
    expect(serialized).not.toContain(OWNER_TOKEN);
    expect(serialized).not.toContain(mcpEnv.CCP_BRIDGE_TOKEN);

    // Revoking twice is idempotent.
    const again = await fetch(`${gateway.url}/api/admin/devices/${deviceId}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).alreadyRevoked).toBe(true);
  });
});
