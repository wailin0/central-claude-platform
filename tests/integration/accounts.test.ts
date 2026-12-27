import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@ccp/logging";
import {
  createGateway,
  type Gateway,
  type GatewayExtraOptions,
  type ServerConfig,
} from "../../apps/server/src/index.js";
import { hashAccountSessionToken, sha256Hex } from "../../apps/server/src/auth.js";
import {
  FileCredentialStore,
  LocalAgent,
  type AgentSnapshot,
} from "../../apps/local-agent/src/index.js";
import type {
  ClaudeRunner,
  RunnerContext,
  RunnerExitInfo,
  RunnerFactory,
} from "../../apps/server/src/sessions/runner.js";

const OWNER_TOKEN = "owner-token-that-is-long-enough-123456";
const ADMIN_PASSWORD = "owner-password-123";
const ALICE_PASSWORD = "alice-password-123";

type JsonResult = { status: number; body: any; headers: Headers };

let tmp: string;
let nowMs: number;
let gatewaySeq = 0;
const gateways: Gateway[] = [];
const agents: LocalAgent[] = [];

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
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function startGateway(
  overrides: Partial<ServerConfig> = {},
  extra: GatewayExtraOptions = {},
): Promise<Gateway> {
  gatewaySeq += 1;
  const dir = path.join(tmp, `gw-${gatewaySeq}`);
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ccp-accounts-${process.pid}-${gatewaySeq}`
      : `/tmp/ccp-acc-${process.pid}-${gatewaySeq}-${Math.random().toString(36).slice(2, 8)}.sock`;
  const gw = await createGateway(
    {
      dataDir: path.join(dir, "data"),
      dbPath: path.join(dir, "data", "metadata.sqlite"),
      ipcSocketPath: socketPath,
      host: "127.0.0.1",
      port: 0,
      ownerToken: OWNER_TOKEN,
      trustProxy: false,
      logLevel: "error",
      clock: () => new Date(nowMs),
      rateLimit: {
        pairingMaxPerWindow: 100,
        pairingWindowMs: 300_000,
        loginMaxPerWindow: 100,
        loginWindowMs: 300_000,
      },
      ...overrides,
    },
    { logger: silentLogger, ...extra },
  );
  await gw.listen();
  gateways.push(gw);
  return gw;
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<JsonResult> {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

function rawSetCookie(res: JsonResult): string {
  return res.headers.get("set-cookie") ?? "";
}

/** Extracts the admin session token from a Set-Cookie header. */
function sessionToken(res: JsonResult): string {
  const match = /ccp_admin_session=([^;]*)/.exec(rawSetCookie(res));
  return match ? decodeURIComponent(match[1]!) : "";
}

function withSession(token: string, headers: Record<string, string> = {}): Record<string, string> {
  return { cookie: `ccp_admin_session=${encodeURIComponent(token)}`, ...headers };
}

async function setupAdmin(
  gw: Gateway,
  opts: { username?: string; password?: string; setupToken?: string | null } = {},
): Promise<{ token: string; account: any; res: JsonResult }> {
  const username = opts.username ?? "owner";
  const password = opts.password ?? ADMIN_PASSWORD;
  const tokenValue = opts.setupToken === undefined ? OWNER_TOKEN : opts.setupToken;
  const res = await postJson(`${gw.url}/admin/api/setup`, {
    username,
    password,
    displayName: "Server Owner",
    ...(tokenValue !== null ? { setupToken: tokenValue } : {}),
  });
  expect(res.status).toBe(201);
  const token = sessionToken(res);
  expect(token).toMatch(/^ccp_sess_/);
  return { token, account: res.body.account, res };
}

async function createAccount(
  gw: Gateway,
  adminToken: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  return postJson(`${gw.url}/admin/api/accounts`, body, withSession(adminToken, headers));
}

async function deviceLogin(
  gw: Gateway,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  return postJson(
    `${gw.url}/api/auth/login`,
    {
      displayName: "Test Laptop",
      platform: "macos",
      agentVersion: "0.1.0",
      ...body,
    },
    headers,
  );
}

function upgradeStatus(wsUrl: string, headers: Record<string, string>): Promise<number> {
  const url = new URL(wsUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        ...headers,
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

async function startAgent(homeName: string): Promise<{
  agent: LocalAgent;
  home: string;
  projectDir: string;
  call: (method: string, apiPath: string, body?: unknown) => Promise<{ status: number; body: any }>;
}> {
  const home = path.join(tmp, homeName);
  const projectDir = path.join(tmp, `${homeName}-project`);
  await fs.promises.mkdir(path.join(projectDir, "src"), { recursive: true });
  await fs.promises.writeFile(path.join(projectDir, "README.md"), "# Account test project\n");
  const agent = new LocalAgent({
    env: {},
    config: {
      homeDir: home,
      ipc: { port: 0 },
      autoConnect: false,
      credentialStore: "file",
      reconnect: { baseMs: 40, maxMs: 160, jitterRatio: 0 },
      logLevel: "error",
    },
    credentialStore: new FileCredentialStore(path.join(home, "credentials")),
    logger: silentLogger,
  });
  await agent.start();
  agents.push(agent);
  const base = `http://127.0.0.1:${agent.ipcPort}`;
  const token = agent.ipcToken!;
  const call = async (method: string, apiPath: string, body?: unknown) => {
    const res = await fetch(`${base}${apiPath}`, {
      method,
      headers: {
        "x-agent-token": token,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { agent, home, projectDir, call };
}

class ScriptedRunner implements ClaudeRunner {
  running = false;
  private readonly eventCbs: Array<(event: Record<string, unknown>) => void> = [];
  private readonly exitCbs: Array<(info: RunnerExitInfo) => void> = [];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  onEvent(cb: (event: Record<string, unknown>) => void): void {
    this.eventCbs.push(cb);
  }

  onExit(cb: (info: RunnerExitInfo) => void): void {
    this.exitCbs.push(cb);
  }

  async start(ctx: RunnerContext): Promise<{ pid: number }> {
    this.running = true;
    queueMicrotask(() => this.emit({ type: "system", subtype: "init", sessionId: ctx.sessionId }));
    return { pid: process.pid };
  }

  private emit(event: Record<string, unknown>): void {
    if (!this.running) return;
    for (const cb of this.eventCbs) cb(event);
  }

  private later(event: Record<string, unknown>, delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.emit(event);
    }, delayMs);
    this.timers.add(timer);
  }

  sendPrompt(text: string): void {
    if (!this.running) throw new Error("Scripted runner is not running");
    if (text === "scenario:result") {
      this.later(
        {
          type: "assistant",
          text: "ignored because the result carries usage",
          toolCalls: [],
          model: "claude-haiku-4-5",
          usage: {
            inputTokens: 999,
            outputTokens: 999,
            cacheCreationInputTokens: 999,
            cacheReadInputTokens: 999,
          },
        },
        5,
      );
      this.later(
        {
          type: "result",
          subtype: "success",
          isError: false,
          result: "done",
          model: "claude-sonnet-4-5",
          totalCostUsd: 0.0123,
          usage: {
            inputTokens: 100,
            outputTokens: 40,
            cacheCreationInputTokens: 10,
            cacheReadInputTokens: 500,
          },
        },
        10,
      );
      return;
    }
    if (text === "scenario:assistant") {
      this.later(
        {
          type: "assistant",
          text: "part one ",
          toolCalls: [],
          model: "claude-haiku-4-5",
          usage: {
            inputTokens: 12,
            outputTokens: 3,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 20,
          },
        },
        5,
      );
      this.later(
        {
          type: "assistant",
          text: "part two",
          toolCalls: [],
          usage: {
            inputTokens: 8,
            outputTokens: 7,
            cacheCreationInputTokens: 4,
            cacheReadInputTokens: 0,
          },
        },
        10,
      );
      this.later({ type: "result", subtype: "success", isError: false, result: "done" }, 15);
      return;
    }
    // "scenario:estimated" (and anything else): no usage counters at all.
    this.later({ type: "assistant", text: "12345678", toolCalls: [] }, 5);
    this.later({ type: "result", subtype: "success", isError: false, result: "done" }, 10);
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.running = false;
    for (const cb of this.exitCbs) cb({ code: 0, signal: null, expected: true });
  }
}

beforeEach(async () => {
  tmp = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-accounts-")),
  );
  nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  gatewaySeq = 0;
});

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.stop();
    } catch {
      /* ignore */
    }
  }
  for (const gw of gateways.splice(0)) {
    try {
      await gw.close();
    } catch {
      /* ignore */
    }
  }
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

describe("admin website assets", () => {
  it("serves the self-contained admin SPA with a strict CSP and safe DOM-only JS", async () => {
    const gw = await startGateway();
    const status = await getJson(`${gw.url}/admin/api/status`);
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ ok: true, setupRequired: true, setupTokenRequired: true });

    const page = await fetch(`${gw.url}/admin`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    const html = await page.text();
    expect(html).toContain('<script src="/admin/assets/app.js" defer></script>');
    expect(html).toContain('<link rel="stylesheet" href="/admin/assets/app.css">');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    for (const p of ["/admin/", "/admin/index.html"]) {
      const res = await fetch(`${gw.url}${p}`);
      expect(res.status).toBe(200);
      await res.text();
    }

    const js = await fetch(`${gw.url}/admin/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    const jsBody = await js.text();
    expect(jsBody.length).toBeGreaterThan(1000);
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "eval(",
    ]) {
      expect(jsBody).not.toContain(forbidden);
    }

    const css = await fetch(`${gw.url}/admin/assets/app.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect((await css.text()).length).toBeGreaterThan(200);

    const missing = await getJson(`${gw.url}/admin/assets/nope.js`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("NOT_FOUND");

    const head = await fetch(`${gw.url}/admin`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const browserRoot = await fetch(`${gw.url}/`, {
      headers: { accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    expect(browserRoot.status).toBe(302);
    expect(browserRoot.headers.get("location")).toBe("/admin");

    const plainRoot = await fetch(`${gw.url}/`, { headers: { accept: "application/json" } });
    expect(plainRoot.status).toBe(404);
    await plainRoot.text();
  });
});

describe("first-admin setup and admin sessions", () => {
  it("requires the owner setup token, sets an HttpOnly SameSite cookie, and blocks repeat setup", async () => {
    const gw = await startGateway();
    expect(gw.store.countAccounts()).toBe(0);

    const noToken = await postJson(`${gw.url}/admin/api/setup`, {
      username: "owner",
      password: ADMIN_PASSWORD,
    });
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe("INVALID_SETUP_TOKEN");

    const wrongToken = await postJson(`${gw.url}/admin/api/setup`, {
      username: "owner",
      password: ADMIN_PASSWORD,
      setupToken: "not-the-owner-token",
    });
    expect(wrongToken.status).toBe(403);
    expect(wrongToken.body.error.code).toBe("INVALID_SETUP_TOKEN");
    expect(gw.store.countAccounts()).toBe(0);

    const setup = await postJson(`${gw.url}/admin/api/setup`, {
      username: "Owner",
      password: ADMIN_PASSWORD,
      displayName: "Server Owner",
      setupToken: OWNER_TOKEN,
    });
    expect(setup.status).toBe(201);
    expect(setup.body.ok).toBe(true);
    expect(setup.body.account).toMatchObject({
      username: "owner",
      displayName: "Server Owner",
      role: "admin",
    });
    expect(Date.parse(setup.body.expiresAt)).toBe(nowMs + 12 * 60 * 60 * 1000);
    expect(JSON.stringify(setup.body)).not.toContain(ADMIN_PASSWORD);

    const setCookie = rawSetCookie(setup);
    expect(setCookie).toContain("ccp_admin_session=ccp_sess_");
    expect(setCookie).toContain("Path=/admin");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Max-Age=43200");
    expect(setCookie).not.toContain("Secure");

    const token = sessionToken(setup);
    const account = gw.store.getAccountByUsername("owner")!;
    expect(account.passwordHash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(account.passwordHash).not.toContain(ADMIN_PASSWORD);
    // Only the hash of the admin session token is stored.
    expect(gw.store.getAccountSession(hashAccountSessionToken(token))?.accountId).toBe(account.id);
    expect(gw.store.getAccountSession(token)).toBeNull();

    const after = await getJson(`${gw.url}/admin/api/status`);
    expect(after.body).toEqual({ ok: true, setupRequired: false, setupTokenRequired: true });

    const again = await postJson(`${gw.url}/admin/api/setup`, {
      username: "other",
      password: ADMIN_PASSWORD,
      setupToken: OWNER_TOKEN,
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_SET_UP");

    // /admin/api/me requires a valid session cookie.
    expect((await getJson(`${gw.url}/admin/api/me`)).status).toBe(401);
    const bogus = await getJson(`${gw.url}/admin/api/me`, withSession("ccp_sess_bogus"));
    expect(bogus.status).toBe(401);
    expect(bogus.body.error.code).toBe("UNAUTHORIZED");
    const me = await getJson(`${gw.url}/admin/api/me`, withSession(token));
    expect(me.status).toBe(200);
    expect(me.body.account).toEqual({
      id: account.id,
      username: "owner",
      displayName: "Server Owner",
      role: "admin",
    });

    // Bad login attempts are rejected; extra JSON fields are strict-rejected.
    const badLogin = await postJson(`${gw.url}/admin/api/login`, {
      username: "owner",
      password: "wrong-password-123",
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.error.code).toBe("INVALID_CREDENTIALS");
    const extraField = await postJson(`${gw.url}/admin/api/login`, {
      username: "owner",
      password: ADMIN_PASSWORD,
      remember: true,
    });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe("INVALID_REQUEST");

    const login = await postJson(`${gw.url}/admin/api/login`, {
      username: "OWNER",
      password: ADMIN_PASSWORD,
    });
    expect(login.status).toBe(200);
    expect(login.body.ok).toBe(true);
    const loginToken = sessionToken(login);
    expect(loginToken).toMatch(/^ccp_sess_/);
    expect(loginToken).not.toBe(token);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(loginToken))).status).toBe(200);

    // Logout clears the cookie and invalidates the token.
    const logout = await postJson(`${gw.url}/admin/api/logout`, {}, withSession(loginToken));
    expect(logout.status).toBe(200);
    expect(rawSetCookie(logout)).toContain("ccp_admin_session=;");
    expect(rawSetCookie(logout)).toContain("Max-Age=0");
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(loginToken))).status).toBe(401);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(token))).status).toBe(200);

    const auditText = JSON.stringify(gw.store.listAudit(200));
    expect(auditText).toContain("account.setup");
    expect(auditText).toContain("admin.login");
    expect(auditText).toContain("admin.logout");
    expect(auditText).not.toContain(ADMIN_PASSWORD);
    expect(auditText).not.toContain(OWNER_TOKEN);
    expect(auditText).not.toContain(token);
    expect(auditText).not.toContain(loginToken);
  });

  it("sets Secure cookies when HTTPS is terminated by a trusted proxy", async () => {
    const gw = await startGateway({ trustProxy: true });
    const res = await postJson(
      `${gw.url}/admin/api/setup`,
      { username: "owner", password: ADMIN_PASSWORD, setupToken: OWNER_TOKEN },
      { "x-forwarded-for": "203.0.113.5", "x-forwarded-proto": "https" },
    );
    expect(res.status).toBe(201);
    const setCookie = rawSetCookie(res);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("; Secure");

    // Without a trusted proxy, a forged X-Forwarded-Proto must not add Secure.
    const direct = await startGateway({ trustProxy: false });
    const directRes = await postJson(
      `${direct.url}/admin/api/setup`,
      { username: "owner", password: ADMIN_PASSWORD, setupToken: OWNER_TOKEN },
      { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" },
    );
    expect(directRes.status).toBe(201);
    expect(rawSetCookie(directRes)).not.toContain("Secure");
  });

  it("allows tokenless setup only from a direct loopback request without forwarding headers", async () => {
    const gw = await startGateway({ ownerToken: null });
    const body = { username: "owner", password: ADMIN_PASSWORD };

    for (const headers of [
      { "x-forwarded-for": "203.0.113.7" },
      { "x-real-ip": "203.0.113.7" },
      { forwarded: "for=203.0.113.7" },
    ]) {
      const res = await postJson(`${gw.url}/admin/api/setup`, body, headers);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("SETUP_FORBIDDEN");
    }
    expect(gw.store.countAccounts()).toBe(0);

    const ok = await postJson(`${gw.url}/admin/api/setup`, body);
    expect(ok.status).toBe(201);
    const status = await getJson(`${gw.url}/admin/api/status`);
    expect(status.body).toEqual({ ok: true, setupRequired: false, setupTokenRequired: false });

    // The legacy owner admin API stays disabled when no owner token is set.
    const legacy = await getJson(`${gw.url}/api/admin/devices`, {
      authorization: "Bearer anything",
    });
    expect(legacy.status).toBe(503);
    expect(legacy.body.error.code).toBe("ADMIN_DISABLED");
  });

  it("requires the setup token even behind a proxy, and rejects expired admin sessions", async () => {
    const gw = await startGateway({ trustProxy: true });
    const proxied = await postJson(
      `${gw.url}/admin/api/setup`,
      { username: "owner", password: ADMIN_PASSWORD },
      { "x-forwarded-for": "203.0.113.5", "x-forwarded-proto": "https" },
    );
    expect(proxied.status).toBe(403);
    expect(proxied.body.error.code).toBe("INVALID_SETUP_TOKEN");

    const res = await postJson(
      `${gw.url}/admin/api/setup`,
      { username: "owner", password: ADMIN_PASSWORD, setupToken: OWNER_TOKEN },
      { "x-forwarded-for": "203.0.113.5", "x-forwarded-proto": "https" },
    );
    expect(res.status).toBe(201);
    const token = sessionToken(res);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(token))).status).toBe(200);

    // Session lives 12 hours from the (injected) clock.
    nowMs += 12 * 60 * 60 * 1000 + 1;
    const expired = await getJson(`${gw.url}/admin/api/me`, withSession(token));
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe("UNAUTHORIZED");
  });
});

describe("admin account management", () => {
  it("creates, lists, disables, enables and resets accounts with origin checks and guards", async () => {
    const gw = await startGateway();
    const { token, account: owner } = await setupAdmin(gw);

    // Cross-origin state-changing requests are rejected even with a valid cookie.
    const crossOrigin = await createAccount(
      gw,
      token,
      { username: "alice", password: ALICE_PASSWORD },
      { origin: "https://evil.example" },
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error.code).toBe("FORBIDDEN_ORIGIN");

    const created = await createAccount(
      gw,
      token,
      {
        username: "Alice",
        password: ALICE_PASSWORD,
        displayName: "Alice Anderson",
        role: "user",
      },
      { origin: gw.url },
    );
    expect(created.status).toBe(201);
    const alice = created.body.account;
    expect(alice).toMatchObject({
      username: "alice",
      displayName: "Alice Anderson",
      role: "user",
      disabledAt: null,
      deviceCount: 0,
      activeDeviceCount: 0,
      sessionCount: 0,
      usage: {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        estimatedTurns: 0,
      },
    });
    const createdText = JSON.stringify(created.body);
    expect(createdText).not.toContain(ALICE_PASSWORD);
    expect(createdText).not.toContain("passwordHash");
    expect(createdText).not.toContain("scrypt$");
    const storedAlice = gw.store.getAccountById(alice.id)!;
    expect(storedAlice.passwordHash).toMatch(/^scrypt\$16384\$8\$1\$/);

    const duplicate = await createAccount(gw, token, {
      username: "ALICE",
      password: ALICE_PASSWORD,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("USERNAME_TAKEN");

    for (const bad of [
      { username: "ab", password: ALICE_PASSWORD },
      { username: "has space", password: ALICE_PASSWORD },
      { username: "alice2", password: "short" },
      { username: "alice2", password: ALICE_PASSWORD, role: "superadmin" },
      { username: "alice2", password: ALICE_PASSWORD, unexpected: true },
    ]) {
      const res = await createAccount(gw, token, bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_REQUEST");
    }

    const admin2 = await createAccount(gw, token, {
      username: "admin2",
      password: "admin2-password-123",
      displayName: "Second Admin",
      role: "admin",
    });
    expect(admin2.status).toBe(201);
    expect(admin2.body.account.role).toBe("admin");

    const list = await getJson(`${gw.url}/admin/api/accounts`, withSession(token));
    expect(list.status).toBe(200);
    expect(list.body.accounts.map((a: any) => a.username).sort()).toEqual([
      "admin2",
      "alice",
      "owner",
    ]);
    expect(JSON.stringify(list.body)).not.toContain("passwordHash");
    expect(JSON.stringify(list.body)).not.toContain("scrypt$");
    expect(JSON.stringify(list.body)).not.toContain(ALICE_PASSWORD);
    expect((await getJson(`${gw.url}/admin/api/accounts`)).status).toBe(401);

    // Non-admin accounts cannot sign in to the admin website.
    const aliceAdminLogin = await postJson(`${gw.url}/admin/api/login`, {
      username: "alice",
      password: ALICE_PASSWORD,
    });
    expect(aliceAdminLogin.status).toBe(403);
    expect(aliceAdminLogin.body.error.code).toBe("ADMIN_REQUIRED");

    // Guards on disable.
    const self = await postJson(
      `${gw.url}/admin/api/accounts/${owner.id}/disable`,
      {},
      withSession(token),
    );
    expect(self.status).toBe(409);
    expect(self.body.error.code).toBe("CANNOT_DISABLE_SELF");
    const unknown = await postJson(
      `${gw.url}/admin/api/accounts/00000000-0000-4000-8000-000000000000/disable`,
      {},
      withSession(token),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("ACCOUNT_NOT_FOUND");
    expect((await getJson(`${gw.url}/admin/api/accounts/nope`, withSession(token))).status).toBe(
      404,
    );
    const unknownEnable = await postJson(
      `${gw.url}/admin/api/accounts/00000000-0000-4000-8000-000000000000/enable`,
      {},
      withSession(token),
    );
    expect(unknownEnable.status).toBe(404);

    // Disable alice: admin login and device login are refused.
    const disabled = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/disable`,
      {},
      withSession(token),
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body.account.disabledAt).toBe(new Date(nowMs).toISOString());
    expect(gw.store.getAccountById(alice.id)!.disabledAt).not.toBeNull();

    const aliceDisabledLogin = await deviceLogin(gw, {
      username: "alice",
      password: ALICE_PASSWORD,
    });
    expect(aliceDisabledLogin.status).toBe(403);
    expect(aliceDisabledLogin.body.error.code).toBe("ACCOUNT_DISABLED");

    // Disabled admins are rejected on the admin website with ACCOUNT_DISABLED.
    const admin2Login = await postJson(`${gw.url}/admin/api/login`, {
      username: "admin2",
      password: "admin2-password-123",
    });
    expect(admin2Login.status).toBe(200);
    const admin2Token = sessionToken(admin2Login);
    expect(
      (
        await postJson(
          `${gw.url}/admin/api/accounts/${admin2.body.account.id}/disable`,
          {},
          withSession(token),
        )
      ).status,
    ).toBe(200);
    const admin2Disabled = await postJson(`${gw.url}/admin/api/login`, {
      username: "admin2",
      password: "admin2-password-123",
    });
    expect(admin2Disabled.status).toBe(403);
    expect(admin2Disabled.body.error.code).toBe("ACCOUNT_DISABLED");
    // Existing admin2 session cookie no longer authenticates.
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(admin2Token))).status).toBe(401);

    // Re-enable alice and reset her password.
    const enabled = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/enable`,
      {},
      withSession(token),
    );
    expect(enabled.status).toBe(200);
    expect(enabled.body.account.disabledAt).toBeNull();

    const firstLogin = await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD });
    expect(firstLogin.status).toBe(201);

    const reset = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/password`,
      { password: "alice-new-password-456" },
      withSession(token),
    );
    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
    expect((await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD })).status).toBe(
      401,
    );
    expect(
      (
        await deviceLogin(gw, {
          username: "alice",
          password: "alice-new-password-456",
        })
      ).status,
    ).toBe(201);
    const badReset = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/password`,
      { password: "short" },
      withSession(token),
    );
    expect(badReset.status).toBe(400);

    // A second admin can disable the first admin (not themselves).
    const admin3 = await createAccount(gw, token, {
      username: "admin3",
      password: "admin3-password-123",
      role: "admin",
    });
    expect(admin3.status).toBe(201);
    const admin3Login = await postJson(`${gw.url}/admin/api/login`, {
      username: "admin3",
      password: "admin3-password-123",
    });
    expect(admin3Login.status).toBe(200);
    const admin3Token = sessionToken(admin3Login);
    const disableOwner = await postJson(
      `${gw.url}/admin/api/accounts/${owner.id}/disable`,
      {},
      withSession(admin3Token),
    );
    expect(disableOwner.status).toBe(200);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(token))).status).toBe(401);

    const auditText = JSON.stringify(gw.store.listAudit(300));
    expect(auditText).toContain("account.create");
    expect(auditText).toContain("account.disable");
    expect(auditText).toContain("account.enable");
    expect(auditText).toContain("account.password_reset");
    expect(auditText).not.toContain(ALICE_PASSWORD);
    expect(auditText).not.toContain("alice-new-password-456");
    expect(auditText).not.toContain("admin2-password-123");
  });

  it("changes the signed-in admin's own password and rotates their session", async () => {
    const gw = await startGateway();
    const { token } = await setupAdmin(gw);

    const wrongCurrent = await postJson(
      `${gw.url}/admin/api/me/password`,
      { currentPassword: "not-my-password", newPassword: "new-owner-password-456" },
      withSession(token),
    );
    expect(wrongCurrent.status).toBe(401);
    expect(wrongCurrent.body.error.code).toBe("INVALID_CREDENTIALS");

    const tooShort = await postJson(
      `${gw.url}/admin/api/me/password`,
      { currentPassword: ADMIN_PASSWORD, newPassword: "short" },
      withSession(token),
    );
    expect(tooShort.status).toBe(400);

    const changed = await postJson(
      `${gw.url}/admin/api/me/password`,
      { currentPassword: ADMIN_PASSWORD, newPassword: "new-owner-password-456" },
      withSession(token),
    );
    expect(changed.status).toBe(200);
    const newToken = sessionToken(changed);
    expect(newToken).toMatch(/^ccp_sess_/);
    expect(newToken).not.toBe(token);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(token))).status).toBe(401);
    expect((await getJson(`${gw.url}/admin/api/me`, withSession(newToken))).status).toBe(200);

    const oldLogin = await postJson(`${gw.url}/admin/api/login`, {
      username: "owner",
      password: ADMIN_PASSWORD,
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await postJson(`${gw.url}/admin/api/login`, {
      username: "owner",
      password: "new-owner-password-456",
    });
    expect(newLogin.status).toBe(200);
  });
});

describe("device login (/api/auth/login)", () => {
  it("issues an account-bound device credential and audits without leaking secrets", async () => {
    const gw = await startGateway();
    const { token } = await setupAdmin(gw);
    const created = await createAccount(gw, token, {
      username: "bob",
      password: "bob-password-123",
      displayName: "Bob Builder",
    });
    expect(created.status).toBe(201);
    const bob = created.body.account;

    const first = await deviceLogin(gw, {
      username: "BOB",
      password: "bob-password-123",
      displayName: "Bob's MacBook",
      platform: "macos",
      agentVersion: "1.2.3",
    });
    expect(first.status).toBe(201);
    expect(first.body.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.body.credential).toMatch(/^ccp_[A-Za-z0-9_-]{20,}$/);
    expect(first.body.serverTime).toBe(new Date(nowMs).toISOString());
    expect(first.body.account).toEqual({
      id: bob.id,
      username: "bob",
      displayName: "Bob Builder",
      role: "user",
    });
    const firstText = JSON.stringify(first.body);
    expect(firstText).not.toContain("bob-password-123");
    expect(firstText).not.toContain("passwordHash");
    expect(firstText).not.toContain("scrypt$");

    const device = gw.store.getDevice(first.body.deviceId)!;
    expect(device.userId).toBe(bob.id);
    expect(device.displayName).toBe("Bob's MacBook");
    expect(device.platform).toBe("macos");
    expect(device.agentVersion).toBe("1.2.3");
    expect(device.revokedAt).toBeNull();
    expect(device.credentialHash).toBe(sha256Hex(first.body.credential));
    expect(JSON.stringify(device)).not.toContain(first.body.credential);
    expect(gw.store.getAccountById(bob.id)!.lastLoginAt).toBe(new Date(nowMs).toISOString());

    // Each successful login creates a fresh device; admins can sign in as devices too.
    const second = await deviceLogin(gw, {
      username: "bob",
      password: "bob-password-123",
      platform: "windows",
    });
    expect(second.status).toBe(201);
    expect(second.body.deviceId).not.toBe(first.body.deviceId);
    expect(second.body.credential).not.toBe(first.body.credential);
    expect(gw.store.listDevicesByAccount(bob.id).length).toBe(2);

    const ownerLogin = await deviceLogin(gw, {
      username: "owner",
      password: ADMIN_PASSWORD,
    });
    expect(ownerLogin.status).toBe(201);
    expect(ownerLogin.body.account.role).toBe("admin");

    const wrongPassword = await deviceLogin(gw, {
      username: "bob",
      password: "wrong-password-123",
    });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe("INVALID_CREDENTIALS");

    const unknownUser = await deviceLogin(gw, {
      username: "nobody",
      password: "whatever-password",
    });
    expect(unknownUser.status).toBe(401);
    expect(unknownUser.body.error.code).toBe("INVALID_CREDENTIALS");

    for (const bad of [
      { username: "bob", password: "bob-password-123", platform: "linux" },
      { username: "bob", password: "bob-password-123", displayName: "" },
      { username: "bob", password: "bob-password-123", extra: true },
      { username: "", password: "bob-password-123" },
    ]) {
      const res = await deviceLogin(gw, bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_REQUEST");
    }

    const audit = gw.store.listAudit(300);
    const actions = audit.map((a) => `${a.action}:${a.outcome}`);
    expect(actions).toContain("account.login:allowed");
    expect(actions).toContain("account.login:denied");
    const auditText = JSON.stringify(audit);
    expect(auditText).not.toContain("bob-password-123");
    expect(auditText).not.toContain("wrong-password-123");
    expect(auditText).not.toContain(first.body.credential);
    expect(auditText).not.toContain(second.body.credential);

    // Legacy owner admin API lists the account ownership of devices.
    const ownerDevices = await getJson(`${gw.url}/api/admin/devices`, {
      authorization: `Bearer ${OWNER_TOKEN}`,
    });
    expect(ownerDevices.status).toBe(200);
    const bobDevice = ownerDevices.body.devices.find((d: any) => d.id === first.body.deviceId);
    expect(bobDevice.userId).toBe(bob.id);
    expect(bobDevice.username).toBe("bob");
  });

  it("shares a per-IP login rate limit across device login, admin login and setup", async () => {
    const gw = await startGateway({
      rateLimit: {
        pairingMaxPerWindow: 100,
        pairingWindowMs: 300_000,
        loginMaxPerWindow: 3,
        loginWindowMs: 60_000,
      },
    });
    // Attempt 1: setup (with token).
    const { token } = await setupAdmin(gw);
    const created = await createAccount(gw, token, {
      username: "alice",
      password: ALICE_PASSWORD,
    });
    expect(created.status).toBe(201);

    // Attempt 2: wrong password.
    expect(
      (await deviceLogin(gw, { username: "alice", password: "wrong-password-123" })).status,
    ).toBe(401);
    // Attempt 3: valid login succeeds.
    expect((await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD })).status).toBe(
      201,
    );

    // Attempt 4 is rate limited even with valid credentials.
    const limited = await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    const adminLimited = await postJson(`${gw.url}/admin/api/login`, {
      username: "owner",
      password: ADMIN_PASSWORD,
    });
    expect(adminLimited.status).toBe(429);
    expect(adminLimited.body.error.code).toBe("RATE_LIMITED");

    const audit = gw.store.listAudit(300);
    expect(
      audit.some(
        (a) =>
          a.action === "account.login" && a.outcome === "denied" && a.resourceId === "rate-limited",
      ),
    ).toBe(true);
    expect(
      audit.some(
        (a) =>
          a.action === "admin.login" && a.outcome === "denied" && a.resourceId === "rate-limited",
      ),
    ).toBe(true);

    // After the window, login works again.
    nowMs += 60_001;
    expect((await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD })).status).toBe(
      201,
    );
    expect(
      (
        await postJson(`${gw.url}/admin/api/login`, {
          username: "owner",
          password: ADMIN_PASSWORD,
        })
      ).status,
    ).toBe(200);
  });
});

describe("local agent account flow, account disabling and usage", () => {
  it("signs in via IPC, shows usage, disables/revokes, re-enables with workspace transfer, and signs out", async () => {
    const gw = await startGateway({
      claude: {
        bin: "claude",
        mock: true,
        disableBuiltinTools: true,
        extraArgs: [],
        mcpBridgeEntry: path.resolve("apps/mcp-bridge/dist/main.js"),
      },
    });
    const { token: adminToken } = await setupAdmin(gw);
    const created = await createAccount(gw, adminToken, {
      username: "alice",
      password: ALICE_PASSWORD,
      displayName: "Alice A",
    });
    expect(created.status).toBe(201);
    const alice = created.body.account;

    const { agent, home, projectDir, call } = await startAgent("alice-agent");
    const before = await call("GET", "/api/snapshot");
    expect(before.status).toBe(200);
    expect(before.body.paired).toBe(false);
    expect(before.body.account).toBeNull();

    // Wrong password: 401, nothing persisted.
    const bad = await call("POST", "/api/login", {
      vpsUrl: gw.url,
      username: "alice",
      password: "wrong-password-123",
      displayName: "Alice Laptop",
    });
    expect(bad.status).toBe(401);
    expect(bad.body.ok).toBe(false);
    expect(bad.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(agent.getSnapshot().paired).toBe(false);
    expect(fs.existsSync(path.join(home, "credentials"))).toBe(false);

    const loggedIn = await call("POST", "/api/login", {
      vpsUrl: gw.url,
      username: "Alice",
      password: ALICE_PASSWORD,
      displayName: "Alice Laptop",
    });
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body.ok).toBe(true);
    expect(loggedIn.body.deviceName).toBe("Alice Laptop");
    expect(loggedIn.body.serverUrl).toBe(gw.url);
    expect(loggedIn.body.account).toEqual({
      id: alice.id,
      username: "alice",
      displayName: "Alice A",
      role: "user",
    });
    const deviceId = loggedIn.body.deviceId as string;
    const credential = (await agent.credentialStore.get(deviceId)) ?? "";
    expect(credential.length).toBeGreaterThan(20);

    // The password is never written to the agent home directory.
    const stateFile = await fs.promises.readFile(path.join(home, "agent.json"), "utf8");
    expect(stateFile).not.toContain(ALICE_PASSWORD);
    expect(stateFile).toContain('"username": "alice"');
    expect(fs.existsSync(path.join(home, "credentials", `${deviceId}.credential`))).toBe(true);

    await waitFor(
      "agent connected and registered with gateway",
      () => agent.getConnectionStatus().state === "connected" && gw.registry.isReady(deviceId),
    );
    const snapAfterLogin = agent.getSnapshot();
    expect(snapAfterLogin.paired).toBe(true);
    expect(snapAfterLogin.account?.username).toBe("alice");

    // Register the workspace and create a session via the extension-facing IPC.
    const reg = await call("POST", "/api/workspaces", {
      path: projectDir,
      displayName: "Account Project",
    });
    expect(reg.status).toBe(201);
    const workspaceId = reg.body.workspace.workspaceId as string;
    await waitFor(
      "workspace registered on gateway",
      () => gw.store.getWorkspace(workspaceId)?.deviceId === deviceId,
    );

    const sessionRes = await call("POST", "/api/request", {
      type: "session.create",
      payload: { workspaceId, title: "Usage Session" },
    });
    expect(sessionRes.status).toBe(200);
    const sessionId = sessionRes.body.result.id as string;
    await waitFor("session idle", () => gw.store.getSession(sessionId)?.state === "idle");

    const promptText = "Hello there, please report usage.";
    const prompted = await call("POST", "/api/request", {
      type: "session.prompt",
      payload: { sessionId, text: promptText },
    });
    expect(prompted.status).toBe(200);
    expect(prompted.body.result).toEqual({ accepted: true });

    // The mock runner reports no usage fields, so the gateway records a flagged estimate.
    const events = await waitFor("usage event recorded", () => {
      const list = gw.store.listUsageEvents({ accountId: alice.id, limit: 10 });
      return list.length === 1 ? list : null;
    });
    const estimated = events[0]!;
    expect(estimated.accountId).toBe(alice.id);
    expect(estimated.deviceId).toBe(deviceId);
    expect(estimated.sessionId).toBe(sessionId);
    expect(estimated.model).toBe("mock-claude");
    expect(estimated.source).toBe("estimated");
    expect(estimated.estimated).toBe(true);
    expect(estimated.costUsd).toBeNull();
    expect(estimated.inputTokens).toBe(Math.ceil(promptText.length / 4));
    expect(estimated.outputTokens).toBeGreaterThan(0);
    expect(estimated.totalTokens).toBe(estimated.inputTokens + estimated.outputTokens);
    await waitFor(
      "session idle after turn",
      () => gw.store.getSession(sessionId)?.state === "idle",
    );

    // Overview and account detail expose the usage under the account.
    const overview = await getJson(`${gw.url}/admin/api/overview`, withSession(adminToken));
    expect(overview.status).toBe(200);
    expect(overview.body.me.username).toBe("owner");
    expect(overview.body.totals.accounts).toBe(2);
    expect(overview.body.totals.devices).toBe(1);
    expect(overview.body.totals.connectedDevices).toBe(1);
    expect(overview.body.totals.sessions).toBe(1);
    expect(overview.body.totals.usage.turns).toBe(1);
    expect(overview.body.totals.usage.estimatedTurns).toBe(1);
    expect(overview.body.totals.usage.totalTokens).toBe(estimated.totalTokens);
    const aliceSummary = overview.body.accounts.find((a: any) => a.id === alice.id);
    expect(aliceSummary).toMatchObject({
      username: "alice",
      deviceCount: 1,
      activeDeviceCount: 1,
      sessionCount: 1,
    });
    expect(aliceSummary.usage.turns).toBe(1);
    expect(aliceSummary.lastLoginAt).toBe(new Date(nowMs).toISOString());
    const auditText = JSON.stringify(overview.body.recentAudit);
    expect(auditText).not.toContain(ALICE_PASSWORD);
    expect(auditText).not.toContain(credential);

    const detail = await getJson(
      `${gw.url}/admin/api/accounts/${alice.id}?days=7`,
      withSession(adminToken),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.account.username).toBe("alice");
    expect(detail.body.usage.allTime.turns).toBe(1);
    expect(detail.body.usage.range.days).toBe(7);
    expect(detail.body.usage.range.since).toBe(new Date(nowMs - 7 * 86_400_000).toISOString());
    expect(detail.body.usage.range.totals.costUsd).toBe(0);
    expect(detail.body.usage.range.byModel).toEqual([
      {
        model: "mock-claude",
        turns: 1,
        inputTokens: estimated.inputTokens,
        outputTokens: estimated.outputTokens,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: estimated.totalTokens,
        costUsd: 0,
        estimatedTurns: 1,
      },
    ]);
    expect(detail.body.usage.range.daily).toHaveLength(1);
    expect(detail.body.usage.range.daily[0]).toMatchObject({ date: "2026-01-01", turns: 1 });
    expect(detail.body.usage.recent).toHaveLength(1);
    expect(detail.body.usage.recent[0]).toMatchObject({
      id: estimated.id,
      source: "estimated",
      estimated: true,
      model: "mock-claude",
    });
    expect(detail.body.devices).toHaveLength(1);
    expect(detail.body.devices[0]).toMatchObject({
      id: deviceId,
      displayName: "Alice Laptop",
      createdAt: new Date(nowMs).toISOString(),
      revokedAt: null,
      agentVersion: expect.any(String),
      connected: true,
    });
    expect(detail.body.devices[0].lastSeenAt).toEqual(expect.any(String));
    expect(["macos", "windows"]).toContain(detail.body.devices[0].platform);
    expect(detail.body.sessions).toHaveLength(1);
    expect(detail.body.sessions[0]).toMatchObject({ id: sessionId, deviceId });

    // Range clamping and bad ranges.
    const clamped = await getJson(
      `${gw.url}/admin/api/accounts/${alice.id}?days=9999`,
      withSession(adminToken),
    );
    expect(clamped.body.usage.range.days).toBe(365);
    const badDays = await getJson(
      `${gw.url}/admin/api/accounts/${alice.id}?days=abc`,
      withSession(adminToken),
    );
    expect(badDays.body.usage.range.days).toBe(30);
    expect((await getJson(`${gw.url}/admin/api/accounts/${alice.id}`)).status).toBe(401);

    // Admin device revoke (on a throwaway second device for alice).
    const throwaway = await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD });
    expect(throwaway.status).toBe(201);
    const throwawayId = throwaway.body.deviceId as string;
    const revoke = await postJson(
      `${gw.url}/admin/api/devices/${throwawayId}/revoke`,
      {},
      withSession(adminToken),
    );
    expect(revoke.status).toBe(200);
    expect(revoke.body).toMatchObject({ ok: true, revoked: true, alreadyRevoked: false });
    expect(gw.store.getDevice(throwawayId)!.revokedAt).not.toBeNull();
    const revokeAgain = await postJson(
      `${gw.url}/admin/api/devices/${throwawayId}/revoke`,
      {},
      withSession(adminToken),
    );
    expect(revokeAgain.status).toBe(200);
    expect(revokeAgain.body.alreadyRevoked).toBe(true);
    const revokeUnknown = await postJson(
      `${gw.url}/admin/api/devices/00000000-0000-4000-8000-000000000000/revoke`,
      {},
      withSession(adminToken),
    );
    expect(revokeUnknown.status).toBe(404);
    expect(revokeUnknown.body.error.code).toBe("DEVICE_NOT_FOUND");

    // Disabling alice revokes the live device, wipes the local credential, closes the
    // WebSocket, stops sessions and blocks new logins.
    const disabled = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/disable`,
      {},
      withSession(adminToken),
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body.account.disabledAt).not.toBeNull();
    expect(disabled.body.account.deviceCount).toBe(2);
    await waitFor("agent credential wiped after account disable", async () => {
      const snap: AgentSnapshot = agent.getSnapshot();
      return (
        snap.paired === false &&
        snap.account === null &&
        snap.connected === false &&
        gw.store.getDevice(deviceId)?.revokedAt !== null
      );
    });
    expect(await agent.credentialStore.get(deviceId)).toBeNull();
    expect(gw.registry.isReady(deviceId)).toBe(false);
    expect(gw.store.getDevice(deviceId)!.revokedAt).not.toBeNull();
    await waitFor(
      "session stopped by account disable",
      () => gw.store.getSession(sessionId)?.state === "stopped",
    );
    expect(gw.store.getSession(sessionId)?.lastError).toContain("Account disabled");

    // The revoked credential cannot reopen a WebSocket.
    expect(
      await upgradeStatus(gw.wsUrl, {
        authorization: `Bearer ${credential}`,
        "x-device-id": deviceId,
      }),
    ).toBe(401);
    expect((await deviceLogin(gw, { username: "alice", password: ALICE_PASSWORD })).status).toBe(
      403,
    );

    // Re-enable: old device stays revoked, a new login gets a new device and the locally
    // remembered workspace is transferred to it automatically.
    const enabled = await postJson(
      `${gw.url}/admin/api/accounts/${alice.id}/enable`,
      {},
      withSession(adminToken),
    );
    expect(enabled.status).toBe(200);
    expect(gw.store.getDevice(deviceId)!.revokedAt).not.toBeNull();

    const relogin = await call("POST", "/api/login", {
      vpsUrl: gw.url,
      username: "alice",
      password: ALICE_PASSWORD,
      displayName: "Alice Laptop 2",
    });
    expect(relogin.status).toBe(200);
    const newDeviceId = relogin.body.deviceId as string;
    expect(newDeviceId).not.toBe(deviceId);
    await waitFor(
      "agent reconnected as new device",
      () => agent.getConnectionStatus().state === "connected" && gw.registry.isReady(newDeviceId),
    );
    await waitFor(
      "workspace transferred to new device",
      () => gw.store.getWorkspace(workspaceId)?.deviceId === newDeviceId,
    );
    expect(gw.store.getWorkspace(workspaceId)?.enabled).toBe(true);
    expect(gw.store.getWorkspace(workspaceId)?.displayName).toBe("Account Project");
    expect(agent.getSnapshot().account?.username).toBe("alice");

    // Sign out via IPC deletes the stored credential and clears identity locally.
    const loggedOut = await call("POST", "/api/logout", {});
    expect(loggedOut.status).toBe(200);
    expect(loggedOut.body).toEqual({ ok: true, wasPaired: true });
    expect(await agent.credentialStore.get(newDeviceId)).toBeNull();
    const snapAfterLogout = agent.getSnapshot();
    expect(snapAfterLogout.paired).toBe(false);
    expect(snapAfterLogout.account).toBeNull();
    expect(snapAfterLogout.connected).toBe(false);
    const stateAfterLogout = await fs.promises.readFile(path.join(home, "agent.json"), "utf8");
    expect(stateAfterLogout).not.toContain(ALICE_PASSWORD);
    expect(JSON.parse(stateAfterLogout)).toMatchObject({
      serverUrl: null,
      deviceId: null,
      account: null,
    });
    // The server-side device row remains until an admin revokes it.
    expect(gw.store.getDevice(newDeviceId)!.revokedAt).toBeNull();
  });

  it("attributes usage per turn from result, assistant or estimated fallbacks", async () => {
    const runnerFactory: RunnerFactory = () => new ScriptedRunner();
    const gw = await startGateway(
      {
        claude: {
          bin: "claude",
          mock: false,
          disableBuiltinTools: true,
          extraArgs: [],
          mcpBridgeEntry: path.resolve("apps/mcp-bridge/dist/main.js"),
        },
      },
      { runnerFactory },
    );
    const { token: adminToken } = await setupAdmin(gw);
    const created = await createAccount(gw, adminToken, {
      username: "carol",
      password: "carol-password-123",
      displayName: "Carol C",
    });
    expect(created.status).toBe(201);
    const carol = created.body.account;

    const { agent, projectDir, call } = await startAgent("carol-agent");
    const login = await call("POST", "/api/login", {
      vpsUrl: gw.url,
      username: "carol",
      password: "carol-password-123",
      displayName: "Carol Laptop",
    });
    expect(login.status).toBe(200);
    const deviceId = login.body.deviceId as string;
    await waitFor(
      "carol connected",
      () => agent.getConnectionStatus().state === "connected" && gw.registry.isReady(deviceId),
    );
    const reg = await call("POST", "/api/workspaces", { path: projectDir, displayName: "Usage" });
    expect(reg.status).toBe(201);
    const workspaceId = reg.body.workspace.workspaceId as string;
    await waitFor(
      "workspace on gateway",
      () => gw.store.getWorkspace(workspaceId)?.deviceId === deviceId,
    );
    const sessionRes = await call("POST", "/api/request", {
      type: "session.create",
      payload: { workspaceId, title: "Usage Attribution" },
    });
    expect(sessionRes.status).toBe(200);
    const sessionId = sessionRes.body.result.id as string;
    await waitFor("session idle", () => gw.store.getSession(sessionId)?.state === "idle");

    for (const text of ["scenario:result", "scenario:assistant", "scenario:estimated"]) {
      const before = gw.store.listUsageEvents({ accountId: carol.id, limit: 10 }).length;
      const prompted = await call("POST", "/api/request", {
        type: "session.prompt",
        payload: { sessionId, text },
      });
      expect(prompted.status).toBe(200);
      await waitFor(`usage for ${text}`, () => {
        const list = gw.store.listUsageEvents({ accountId: carol.id, limit: 10 });
        return list.length === before + 1 && gw.store.getSession(sessionId)?.state === "idle";
      });
    }

    const rows = gw.store.listUsageEvents({ accountId: carol.id, limit: 10 });
    expect(rows).toHaveLength(3);
    const bySource = new Map(rows.map((r) => [r.source, r]));

    const fromResult = bySource.get("claude-result")!;
    expect(fromResult).toMatchObject({
      accountId: carol.id,
      deviceId,
      sessionId,
      model: "claude-sonnet-4-5",
      inputTokens: 100,
      outputTokens: 40,
      cacheCreationTokens: 10,
      cacheReadTokens: 500,
      totalTokens: 650,
      costUsd: 0.0123,
      estimated: false,
    });

    const fromAssistant = bySource.get("claude-assistant")!;
    expect(fromAssistant).toMatchObject({
      model: "claude-haiku-4-5",
      inputTokens: 20,
      outputTokens: 10,
      cacheCreationTokens: 4,
      cacheReadTokens: 20,
      totalTokens: 54,
      costUsd: null,
      estimated: false,
    });

    const fromEstimate = bySource.get("estimated")!;
    // Estimates reuse the session's last known model but are flagged estimated.
    expect(fromEstimate).toMatchObject({
      model: "claude-haiku-4-5",
      inputTokens: Math.ceil("scenario:estimated".length / 4),
      outputTokens: 2,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: Math.ceil("scenario:estimated".length / 4) + 2,
      costUsd: null,
      estimated: true,
    });

    const detail = await getJson(
      `${gw.url}/admin/api/accounts/${carol.id}?days=30`,
      withSession(adminToken),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.usage.allTime).toEqual({
      turns: 3,
      inputTokens: 125,
      outputTokens: 52,
      cacheCreationTokens: 14,
      cacheReadTokens: 520,
      totalTokens: 711,
      costUsd: 0.0123,
      estimatedTurns: 1,
    });
    expect(detail.body.usage.range.totals).toEqual(detail.body.usage.allTime);
    expect(detail.body.usage.range.byModel).toEqual([
      {
        model: "claude-sonnet-4-5",
        turns: 1,
        inputTokens: 100,
        outputTokens: 40,
        cacheCreationTokens: 10,
        cacheReadTokens: 500,
        totalTokens: 650,
        costUsd: 0.0123,
        estimatedTurns: 0,
      },
      {
        model: "claude-haiku-4-5",
        turns: 2,
        inputTokens: 25,
        outputTokens: 12,
        cacheCreationTokens: 4,
        cacheReadTokens: 20,
        totalTokens: 61,
        costUsd: 0,
        estimatedTurns: 1,
      },
    ]);
    expect(detail.body.usage.recent.map((e: any) => e.source).sort()).toEqual([
      "claude-assistant",
      "claude-result",
      "estimated",
    ]);
  });
});
