import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { Logger } from "@ccp/logging";
import type { LocalAgent } from "./agent.js";
import { AgentError } from "./errors.js";

const MAX_BODY_BYTES = 512 * 1024;

const pairBodySchema = z
  .object({
    vpsUrl: z.string().min(1).max(2000),
    code: z.string().min(4).max(64),
    displayName: z.string().min(1).max(80).optional(),
  })
  .strict();

const loginBodySchema = z
  .object({
    vpsUrl: z.string().min(1).max(2000),
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(200),
    displayName: z.string().min(1).max(80).optional(),
  })
  .strict();

const workspaceBodySchema = z
  .object({
    path: z.string().min(1).max(4096),
    displayName: z.string().min(1).max(120).optional(),
  })
  .strict();

const decideBodySchema = z
  .object({
    decision: z.enum(["approve", "deny"]),
    reason: z.string().max(500).optional(),
  })
  .strict();

const CONTROL_TYPES = [
  "session.create",
  "session.list",
  "session.resume",
  "session.stop",
  "session.prompt",
  "session.history",
  "session.logs",
] as const;

const requestBodySchema = z
  .object({
    type: z.enum(CONTROL_TYPES),
    payload: z.record(z.unknown()).default({}),
  })
  .strict();

function localTimingSafeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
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
        reject(new AgentError("PAYLOAD_TOO_LARGE", "Request body is too large"));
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

function parseJson(raw: Buffer): unknown {
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AgentError("INVALID_JSON", "Request body is not valid JSON");
  }
}

function statusForError(err: unknown): number {
  if (err instanceof AgentError) {
    if (err.code === "NOT_PAIRED" || err.code === "NOT_CONNECTED") return 503;
    if (
      err.code === "CONTROL_TIMEOUT" ||
      err.code === "PAIRING_UNREACHABLE" ||
      err.code === "LOGIN_UNREACHABLE"
    )
      return 504;
    if (
      err.code === "INVALID_PAIRING_CODE" ||
      err.code === "INVALID_CREDENTIALS" ||
      err.code === "UNAUTHORIZED"
    )
      return 401;
    if (err.code === "ACCOUNT_DISABLED") return 403;
    if (err.code === "RATE_LIMITED") return 429;
    if (err.code === "PAYLOAD_TOO_LARGE") return 413;
    if (err.code.endsWith("_NOT_FOUND")) return 404;
    if (
      err.code === "WORKSPACE_REGISTRATION_TIMEOUT" ||
      err.code === "APPROVAL_ALREADY_DECIDED" ||
      err.code === "SESSION_NOT_RUNNING" ||
      err.code === "SESSION_STOPPING" ||
      err.code === "INVALID_SESSION_STATE" ||
      err.code === "WORKSPACE_DISABLED" ||
      err.code === "PATCH_CONFLICT"
    ) {
      return 409;
    }
    if (err.code === "FORBIDDEN_HOST" || err.code === "FORBIDDEN_ORIGIN") return 403;
    return 400;
  }
  return 500;
}

/**
 * Authenticated loopback HTTP API used by the VS Code extension and CLI.
 * Binds 127.0.0.1 only and requires the per-installation secret on every request.
 */
export class LocalIpcServer {
  private server: http.Server | null = null;
  private port = 0;
  private readonly token: string;
  private readonly host: string;

  constructor(
    private readonly opts: {
      agent: LocalAgent;
      host: string;
      port: number;
      token: string;
      logger: Logger;
    },
  ) {
    this.token = opts.token;
    // Only ever bind loopback.
    this.host = opts.host === "localhost" || opts.host === "::1" ? "127.0.0.1" : opts.host;
    if (this.host !== "127.0.0.1") {
      throw new Error("Local IPC must bind to 127.0.0.1");
    }
  }

  listen(): Promise<{ port: number }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.route(req, res).catch((err) => {
          const status = statusForError(err);
          const code = err instanceof AgentError ? err.code : "INTERNAL_ERROR";
          const message = err instanceof Error ? err.message : "Internal error";
          if (status >= 500) {
            this.opts.logger.warn("Local IPC request failed", { error: message, code });
          }
          sendJson(res, status, { ok: false, error: { code, message } });
        });
      });
      this.server = server;
      server.once("error", reject);
      server.listen(this.opts.port, this.host, () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo;
        this.port = addr.port;
        resolve({ port: this.port });
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server;
      if (!server) {
        resolve();
        return;
      }
      this.server = null;
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private authenticate(req: IncomingMessage): void {
    const host = req.headers.host;
    const allowedHosts = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `[::1]:${this.port}`,
    ]);
    if (!host || !allowedHosts.has(host)) {
      throw new AgentError("FORBIDDEN_HOST", "Invalid Host header");
    }
    if (req.headers.origin) {
      // Browser origins are not part of the local API contract.
      throw new AgentError("FORBIDDEN_ORIGIN", "Cross-origin requests are not allowed");
    }
    const header = req.headers["x-agent-token"];
    if (typeof header !== "string" || !header || !localTimingSafeEqual(header, this.token)) {
      throw new AgentError("UNAUTHORIZED", "Missing or invalid agent token");
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.authenticate(req);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const agent = this.opts.agent;

    if (method === "GET" && pathname === "/api/status") {
      sendJson(res, 200, { ok: true, ...agent.getSnapshot(), ipcPort: this.port });
      return;
    }

    if (method === "GET" && pathname === "/api/snapshot") {
      sendJson(res, 200, agent.getSnapshot());
      return;
    }

    if (method === "POST" && pathname === "/api/pair") {
      const raw = await readBody(req, 32 * 1024);
      const parsed = pairBodySchema.safeParse(parseJson(raw));
      if (!parsed.success) throw new AgentError("INVALID_REQUEST", "Invalid pairing request");
      const result = await agent.pair(parsed.data);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && pathname === "/api/login") {
      const raw = await readBody(req, 32 * 1024);
      const parsed = loginBodySchema.safeParse(parseJson(raw));
      if (!parsed.success) throw new AgentError("INVALID_REQUEST", "Invalid login request");
      const result = await agent.login(parsed.data);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && pathname === "/api/logout") {
      req.resume();
      const result = await agent.logout();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "POST" && pathname === "/api/connect") {
      req.resume();
      agent.connect();
      sendJson(res, 200, { ok: true, connection: agent.getConnectionStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/disconnect") {
      req.resume();
      agent.disconnect();
      sendJson(res, 200, { ok: true, connection: agent.getConnectionStatus() });
      return;
    }

    if (method === "GET" && pathname === "/api/workspaces") {
      sendJson(res, 200, { workspaces: agent.listWorkspacesPublic() });
      return;
    }

    if (method === "POST" && pathname === "/api/workspaces") {
      const raw = await readBody(req, 16 * 1024);
      const parsed = workspaceBodySchema.safeParse(parseJson(raw));
      if (!parsed.success) throw new AgentError("INVALID_REQUEST", "Invalid workspace request");
      const workspace = await agent.registerWorkspace(parsed.data.path, parsed.data.displayName);
      sendJson(res, 201, { ok: true, workspace });
      return;
    }

    const workspaceMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && workspaceMatch) {
      req.resume();
      const id = decodeURIComponent(workspaceMatch[1]!);
      const removed = agent.unregisterWorkspace(id);
      if (!removed)
        throw new AgentError("WORKSPACE_NOT_FOUND", "Workspace is not registered on this device");
      sendJson(res, 200, { ok: true, removed: true });
      return;
    }

    if (method === "GET" && pathname === "/api/proposals") {
      sendJson(res, 200, { proposals: agent.proposals.list() });
      return;
    }

    const proposalMatch = /^\/api\/proposals\/([^/]+)$/.exec(pathname);
    if (method === "GET" && proposalMatch) {
      try {
        sendJson(res, 200, { proposal: agent.getProposal(decodeURIComponent(proposalMatch[1]!)) });
      } catch {
        throw new AgentError("PROPOSAL_NOT_FOUND", "Patch proposal not found");
      }
      return;
    }

    if (method === "GET" && pathname === "/api/approvals") {
      sendJson(res, 200, {
        approvals: agent.approvals.list(),
        pending: agent.approvals.pendingCount(),
      });
      return;
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
    if (method === "POST" && approvalMatch) {
      const raw = await readBody(req, 16 * 1024);
      const parsed = decideBodySchema.safeParse(parseJson(raw));
      if (!parsed.success) throw new AgentError("INVALID_REQUEST", "Invalid approval decision");
      const record = agent.decideApproval(
        decodeURIComponent(approvalMatch[1]!),
        parsed.data.decision,
        parsed.data.reason,
      );
      sendJson(res, 200, { ok: true, approval: record });
      return;
    }

    if (method === "POST" && pathname === "/api/request") {
      const raw = await readBody(req, MAX_BODY_BYTES);
      const parsed = requestBodySchema.safeParse(parseJson(raw));
      if (!parsed.success) throw new AgentError("INVALID_REQUEST", "Invalid control request");
      const result = await agent.control(parsed.data.type, parsed.data.payload);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      this.handleEvents(req, res);
      return;
    }

    throw new AgentError("NOT_FOUND", "Not found");
  }

  private handleEvents(req: IncomingMessage, res: ServerResponse): void {
    const agent = this.opts.agent;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    const writeEvent = (type: string, data: unknown): void => {
      try {
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* connection closed */
      }
    };
    writeEvent("snapshot", agent.getSnapshot());
    const unsubscribe = agent.onEvent((event) => writeEvent(event.type, event.data));
    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        /* ignore */
      }
    }, 15_000);
    ping.unref?.();
    const cleanup = () => {
      clearInterval(ping);
      unsubscribe();
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
  }
}
