import http from "node:http";
import type { IpcToolRequest, ToolName } from "@ccp/protocol";

export type BridgeIpcError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export type IpcResult = { ok: true; result: unknown } | { ok: false; error: BridgeIpcError };

export interface GatewayIpcClient {
  callTool(tool: ToolName, args: Record<string, unknown>): Promise<IpcResult>;
}

export type HttpIpcClientOptions = {
  socketPath: string;
  sessionId: string;
  bridgeToken: string;
  /** Hard upper bound for waiting on the gateway (approval + task timeouts live server-side). */
  timeoutMs?: number;
  maxResponseBytes?: number;
};

/**
 * Talks to the gateway over the private local IPC socket. The bridge never
 * talks to client devices or the public network directly.
 */
export class HttpIpcClient implements GatewayIpcClient {
  constructor(private readonly opts: HttpIpcClientOptions) {}

  callTool(tool: ToolName, args: Record<string, unknown>): Promise<IpcResult> {
    const payload: IpcToolRequest = { tool, arguments: args };
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const timeoutMs = this.opts.timeoutMs ?? 20 * 60 * 1000;
    const maxResponseBytes = this.opts.maxResponseBytes ?? 8 * 1024 * 1024;

    return new Promise<IpcResult>((resolve) => {
      let settled = false;
      const finish = (result: IpcResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const req = http.request(
        {
          socketPath: this.opts.socketPath,
          path: "/ipc/tool",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": body.byteLength,
            "x-session-id": this.opts.sessionId,
            "x-bridge-token": this.opts.bridgeToken,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              req.destroy();
              finish({
                ok: false,
                error: { code: "RESPONSE_TOO_LARGE", message: "Gateway response was too large" },
              });
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            try {
              const parsed = JSON.parse(text) as {
                ok?: boolean;
                result?: unknown;
                error?: BridgeIpcError;
              };
              if (parsed.ok === true) {
                finish({ ok: true, result: parsed.result });
              } else {
                finish({
                  ok: false,
                  error: parsed.error ?? {
                    code: "GATEWAY_ERROR",
                    message: `Gateway returned HTTP ${res.statusCode}`,
                  },
                });
              }
            } catch {
              finish({
                ok: false,
                error: {
                  code: "INVALID_GATEWAY_RESPONSE",
                  message: "Gateway IPC response was not JSON",
                },
              });
            }
          });
          res.on("error", () => {
            finish({
              ok: false,
              error: { code: "BRIDGE_IPC_ERROR", message: "IPC response stream failed" },
            });
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        finish({
          ok: false,
          error: { code: "BRIDGE_IPC_TIMEOUT", message: "Gateway IPC request timed out" },
        });
      });
      req.on("error", (err) => {
        finish({
          ok: false,
          error: { code: "BRIDGE_IPC_ERROR", message: `Gateway IPC unavailable: ${err.message}` },
        });
      });
      req.end(body);
    });
  }
}
