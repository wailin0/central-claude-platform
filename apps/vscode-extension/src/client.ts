import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";

export type AgentConnectionStatus = {
  state: string;
  attempt: number;
  lastError: string | null;
  connectedAt: string | null;
};

export type AgentAccount = {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
};

export type AgentSnapshot = {
  paired: boolean;
  connected: boolean;
  connection: AgentConnectionStatus;
  deviceId: string | null;
  deviceName: string;
  platform: string;
  vpsUrl: string | null;
  agentVersion: string;
  /** Server account this device is signed in with; null for legacy pairing-code devices. */
  account: AgentAccount | null;
  pendingApprovals: number;
  approvals: Array<Record<string, unknown>>;
  workspaces: Array<Record<string, unknown>>;
  proposals: Array<Record<string, unknown>>;
};

type IpcResponse = { status: number; body: Record<string, unknown> };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * HTTP client for the authenticated loopback API of the local agent.
 * The per-installation token is read from the agent home directory at call time
 * and never stored in VS Code settings.
 */
export class AgentClient {
  constructor(
    private readonly baseUrl: () => string,
    private readonly agentHome: () => string,
  ) {}

  private endpoint(): { host: string; port: number } {
    let url: URL;
    try {
      url = new URL(this.baseUrl());
    } catch {
      throw new Error("Invalid centralClaude.agentUrl setting");
    }
    if (url.protocol !== "http:") {
      throw new Error("centralClaude.agentUrl must use http:// loopback");
    }
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) {
      throw new Error("centralClaude.agentUrl must point to 127.0.0.1 or localhost");
    }
    return { host: "127.0.0.1", port: Number(url.port || 80) };
  }

  private token(): string {
    const home = this.agentHome().startsWith("~")
      ? path.join(os.homedir(), this.agentHome().slice(1))
      : this.agentHome();
    const tokenPath = path.join(process.env.CCP_AGENT_HOME || home, "ipc-token");
    try {
      const token = fs.readFileSync(tokenPath, "utf8").trim();
      if (token.length < 16) throw new Error("token file is empty");
      return token;
    } catch {
      throw new Error(
        "Local agent is not running or its token is unavailable. Start it with `central-agent run`.",
      );
    }
  }

  private rawRequest(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<IpcResponse> {
    return new Promise<IpcResponse>((resolve, reject) => {
      let ep: { host: string; port: number };
      let token: string;
      try {
        ep = this.endpoint();
        token = this.token();
      } catch (err) {
        reject(err);
        return;
      }
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const headers: Record<string, string | number> = {
        "x-agent-token": token,
        accept: "application/json",
      };
      if (payload) {
        headers["content-type"] = "application/json";
        headers["content-length"] = payload.byteLength;
      }
      const req = http.request(
        { host: ep.host, port: ep.port, path: apiPath, method, headers, timeout: timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (c: Buffer) => {
            total += c.length;
            if (total > 8 * 1024 * 1024) {
              req.destroy();
              reject(new Error("Local agent response was too large"));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: Record<string, unknown>;
            try {
              parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
            } catch {
              reject(new Error("Local agent returned invalid JSON"));
              return;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Local agent request timed out"));
      });
      req.on("error", (err) => {
        reject(
          new Error(
            `Local agent is not reachable (${err.message}). Start it with \`central-agent run\`.`,
          ),
        );
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async unwrap<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await this.rawRequest(method, apiPath, body, timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      const err = res.body.error as { message?: string; code?: string } | undefined;
      const error = new Error(err?.message || `Local agent error (HTTP ${res.status})`);
      (error as Error & { code?: string }).code = err?.code;
      throw error;
    }
    return res.body as T;
  }

  async getStatus(): Promise<AgentSnapshot & { ipcPort?: number }> {
    return this.unwrap("GET", "/api/status");
  }

  async getSnapshot(): Promise<AgentSnapshot> {
    return this.unwrap("GET", "/api/snapshot");
  }

  async pair(vpsUrl: string, code: string, displayName?: string): Promise<void> {
    await this.unwrap("POST", "/api/pair", {
      vpsUrl,
      code,
      ...(displayName ? { displayName } : {}),
    });
  }

  /** Signs the local agent in with a server account (username + password). */
  async login(
    vpsUrl: string,
    username: string,
    password: string,
    displayName?: string,
  ): Promise<void> {
    await this.unwrap("POST", "/api/login", {
      vpsUrl,
      username,
      password,
      ...(displayName ? { displayName } : {}),
    });
  }

  /** Signs the local agent out locally and deletes the stored device credential. */
  async logout(): Promise<void> {
    await this.unwrap("POST", "/api/logout", {});
  }

  async connect(): Promise<void> {
    await this.unwrap("POST", "/api/connect");
  }

  async disconnect(): Promise<void> {
    await this.unwrap("POST", "/api/disconnect");
  }

  async registerWorkspace(
    folderPath: string,
    displayName?: string,
  ): Promise<Record<string, unknown>> {
    const res = await this.unwrap<{ workspace: Record<string, unknown> }>(
      "POST",
      "/api/workspaces",
      {
        path: folderPath,
        ...(displayName ? { displayName } : {}),
      },
    );
    return res.workspace;
  }

  async unregisterWorkspace(workspaceId: string): Promise<void> {
    if (!isUuid(workspaceId)) throw new Error("Invalid workspace id");
    await this.unwrap("DELETE", `/api/workspaces/${encodeURIComponent(workspaceId)}`);
  }

  async decideApproval(
    approvalId: string,
    decision: "approve" | "deny",
    reason?: string,
  ): Promise<void> {
    if (!isUuid(approvalId)) throw new Error("Invalid approval id");
    await this.unwrap("POST", `/api/approvals/${encodeURIComponent(approvalId)}/decide`, {
      decision,
      ...(reason ? { reason } : {}),
    });
  }

  async request<T = unknown>(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<T> {
    const res = await this.unwrap<{ result: T }>(
      "POST",
      "/api/request",
      { type, payload },
      timeoutMs,
    );
    return res.result;
  }

  async getProposal(proposalId: string): Promise<Record<string, unknown>> {
    if (!isUuid(proposalId)) throw new Error("Invalid proposal id");
    const res = await this.unwrap<{ proposal: Record<string, unknown> }>(
      "GET",
      `/api/proposals/${encodeURIComponent(proposalId)}`,
    );
    return res.proposal;
  }

  /**
   * Subscribe to the local agent's SSE stream. Reconnects automatically until
   * the returned disposer is called.
   */
  subscribe(
    onEvent: (type: string, data: unknown) => void,
    onError: (message: string) => void,
  ): () => void {
    let disposed = false;
    let activeReq: http.ClientRequest | null = null;
    let retryTimer: NodeJS.Timeout | null = null;

    const connect = (): void => {
      if (disposed) return;
      let ep: { host: string; port: number };
      let token: string;
      try {
        ep = this.endpoint();
        token = this.token();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        retryTimer = setTimeout(connect, 2000);
        return;
      }
      const req = http.request(
        {
          host: ep.host,
          port: ep.port,
          path: "/api/events",
          method: "GET",
          headers: { "x-agent-token": token, accept: "text/event-stream" },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            onError(`Local agent event stream returned HTTP ${res.statusCode}`);
            scheduleRetry();
            return;
          }
          res.setEncoding("utf8");
          let buffer = "";
          let eventType = "message";
          res.on("data", (chunk: string) => {
            buffer += chunk;
            let idx: number;
            while ((idx = buffer.indexOf("\n")) !== -1) {
              const line = buffer.slice(0, idx).replace(/\r$/, "");
              buffer = buffer.slice(idx + 1);
              if (line === "") {
                eventType = "message";
                continue;
              }
              if (line.startsWith(":")) continue;
              if (line.startsWith("event:")) {
                eventType = line.slice(6).trim();
                continue;
              }
              if (line.startsWith("data:")) {
                const raw = line.slice(5).trim();
                try {
                  onEvent(eventType, JSON.parse(raw));
                } catch {
                  /* ignore malformed event */
                }
              }
            }
          });
          res.on("end", () => scheduleRetry());
          res.on("error", () => scheduleRetry());
        },
      );
      activeReq = req;
      req.on("error", () => scheduleRetry());
      req.end();
    };

    const scheduleRetry = (): void => {
      if (disposed || retryTimer) return;
      activeReq = null;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, 2000);
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      activeReq?.destroy();
    };
  }
}

export type AdminRequestResult = { status: number; body: Record<string, unknown> };

/** One-off owner admin API call to the VPS (token supplied by the user, never stored). */
export function adminRequest(
  vpsUrl: string,
  method: string,
  apiPath: string,
  ownerToken: string,
  body?: unknown,
): Promise<AdminRequestResult> {
  return new Promise<AdminRequestResult>((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(vpsUrl);
    } catch {
      reject(new Error("Invalid VPS URL"));
      return;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      reject(new Error("VPS URL must use https://"));
      return;
    }
    if (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      reject(new Error("VPS URL must use https://"));
      return;
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname.replace(/\/+$/, "")}${apiPath}`,
        method,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          accept: "application/json",
          ...(payload
            ? { "content-type": "application/json", "content-length": payload.byteLength }
            : {}),
        },
        timeout: 20_000,
      },
      (res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
              string,
              unknown
            >;
            resolve({ status: res.statusCode ?? 0, body: parsed });
          } catch {
            reject(new Error("VPS returned invalid JSON"));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Admin request timed out"));
    });
    req.on("error", (err: Error) => reject(new Error(`Could not reach VPS: ${err.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}
