import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mcpQualifiedToolName } from "@ccp/shared-types";
import type { Logger } from "@ccp/logging";

export type RunnerContext = {
  sessionId: string;
  cwd: string;
  mcpConfigPath: string;
  bridgeToken: string;
  ipcSocketPath: string;
  allowedTools: readonly string[];
  mcpBridgeEntry: string;
};

export type RunnerExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  expected: boolean;
};

export interface ClaudeRunner {
  readonly running: boolean;
  start(ctx: RunnerContext): Promise<{ pid: number }>;
  sendPrompt(text: string): void;
  stop(): Promise<void>;
  onEvent(cb: (event: Record<string, unknown>) => void): void;
  onExit(cb: (info: RunnerExitInfo) => void): void;
}

export type RunnerFactory = (opts: {
  sessionId: string;
  logger: Logger;
  command: string;
  disableBuiltinTools: boolean;
  extraArgs: string[];
}) => ClaudeRunner;

const MAX_TOOL_INPUT_CHARS = 4000;
const MAX_RESULT_CHARS = 8000;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
}

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
};

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function pickNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const n = nonNegativeNumber(obj[key]);
    if (n !== null) return n;
  }
  return null;
}

/**
 * Extracts Anthropic/Claude Code token usage from a stream-json `usage` object
 * (snake_case as emitted by the CLI, or camelCase). Returns null when the object
 * carries no recognised token counters, so callers can distinguish "not reported"
 * from a real zero-usage turn.
 */
export function extractStreamUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const input = pickNumber(obj, "input_tokens", "inputTokens");
  const output = pickNumber(obj, "output_tokens", "outputTokens");
  const cacheCreation = pickNumber(obj, "cache_creation_input_tokens", "cacheCreationInputTokens");
  const cacheRead = pickNumber(obj, "cache_read_input_tokens", "cacheReadInputTokens");
  if (input === null && output === null && cacheCreation === null && cacheRead === null) {
    return null;
  }
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheCreationInputTokens: cacheCreation ?? 0,
    cacheReadInputTokens: cacheRead ?? 0,
  };
}

/**
 * Normalise one line of Claude Code `--output-format stream-json` output into
 * the platform's session event shape. Unknown or malformed lines return null.
 */
export function normalizeClaudeStreamLine(line: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  const type = msg.type;

  if (type === "system") {
    return {
      type: "system",
      subtype: typeof msg.subtype === "string" ? msg.subtype : undefined,
      sessionId: typeof msg.session_id === "string" ? msg.session_id : undefined,
      model: typeof msg.model === "string" ? msg.model : undefined,
    };
  }

  if (type === "assistant") {
    const message = (msg.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(message.content) ? message.content : [];
    const texts: string[] = [];
    const toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      if (b.type === "tool_use") {
        let input: unknown = b.input;
        try {
          const serialised = JSON.stringify(input ?? {});
          if (serialised && serialised.length > MAX_TOOL_INPUT_CHARS) {
            input = { truncated: true, preview: serialised.slice(0, MAX_TOOL_INPUT_CHARS) };
          }
        } catch {
          input = undefined;
        }
        toolCalls.push({
          id: typeof b.id === "string" ? b.id : "",
          name: typeof b.name === "string" ? b.name : "unknown",
          input,
        });
      }
    }
    const usage = extractStreamUsage(message.usage);
    const model = typeof message.model === "string" ? message.model : undefined;
    return {
      type: "assistant",
      text: texts.join(""),
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(model ? { model } : {}),
    };
  }

  if (type === "user") {
    const message = (msg.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(message.content) ? message.content : [];
    const results: Array<{ toolUseId: string; isError: boolean; content: string }> = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_result") continue;
      let text = "";
      if (typeof b.content === "string") text = b.content;
      else if (Array.isArray(b.content)) {
        text = b.content
          .map((c) =>
            c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "",
          )
          .join("\n");
      }
      results.push({
        toolUseId: typeof b.tool_use_id === "string" ? b.tool_use_id : "",
        isError: b.is_error === true,
        content: truncate(text, MAX_RESULT_CHARS),
      });
    }
    return results.length ? { type: "tool_result", results } : null;
  }

  if (type === "result") {
    const usage = extractStreamUsage(msg.usage);
    const model = typeof msg.model === "string" ? msg.model : undefined;
    return {
      type: "result",
      subtype: typeof msg.subtype === "string" ? msg.subtype : undefined,
      isError: msg.is_error === true,
      result: typeof msg.result === "string" ? truncate(msg.result, MAX_RESULT_CHARS) : undefined,
      durationMs: typeof msg.duration_ms === "number" ? msg.duration_ms : undefined,
      numTurns: typeof msg.num_turns === "number" ? msg.num_turns : undefined,
      totalCostUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined,
      ...(usage ? { usage } : {}),
      ...(model ? { model } : {}),
    };
  }

  if (type === "stream_event") {
    const ev = msg.event as Record<string, unknown> | undefined;
    if (ev?.type === "content_block_delta") {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        return { type: "assistant_delta", text: delta.text };
      }
    }
    return null;
  }

  return null;
}

/** Environment passed to the Claude CLI child: minimal, no gateway secrets. */
export function buildClaudeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowedExact = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SHELL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
  ]);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowedExact.has(key) || key.startsWith("CLAUDE_") || key.startsWith("ANTHROPIC_")) {
      out[key] = value;
    }
  }
  return out;
}

export function buildClaudeCliArgs(opts: {
  mcpConfigPath: string;
  allowedTools: readonly string[];
  disableBuiltinTools: boolean;
  extraArgs?: readonly string[];
}): string[] {
  const args = [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--strict-mcp-config",
    "--mcp-config",
    opts.mcpConfigPath,
    "--allowedTools",
    opts.allowedTools.map((t) => mcpQualifiedToolName(t as never)).join(","),
  ];
  if (opts.disableBuiltinTools) {
    // Restrict Claude to the explicit MCP tools only. Verify this flag against
    // `claude --help` for the pinned CLI version before production use.
    args.push("--tools", "");
  }
  if (opts.extraArgs?.length) args.push(...opts.extraArgs);
  return args;
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // Children are spawned detached, so the child is a process-group leader.
      process.kill(-pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

export class ClaudeCliRunner implements ClaudeRunner {
  private child: ChildProcessWithoutNullStreams | null = null;
  private expectedExit = false;
  private _running = false;
  private eventCbs: Array<(event: Record<string, unknown>) => void> = [];
  private exitCbs: Array<(info: RunnerExitInfo) => void> = [];
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private exitPromise: Promise<void> | null = null;
  private resolveExit: (() => void) | null = null;

  constructor(
    private readonly opts: {
      logger: Logger;
      command: string;
      disableBuiltinTools: boolean;
      extraArgs?: string[];
    },
  ) {}

  get running(): boolean {
    return this._running;
  }

  onEvent(cb: (event: Record<string, unknown>) => void): void {
    this.eventCbs.push(cb);
  }

  onExit(cb: (info: RunnerExitInfo) => void): void {
    this.exitCbs.push(cb);
  }

  private emitEvent(event: Record<string, unknown>): void {
    for (const cb of this.eventCbs) {
      try {
        cb(event);
      } catch (err) {
        this.opts.logger.warn("Session event handler failed", { error: String(err) });
      }
    }
  }

  start(ctx: RunnerContext): Promise<{ pid: number }> {
    if (this.child) return Promise.reject(new Error("Runner already started"));
    this.currentSessionId = ctx.sessionId;
    const args = buildClaudeCliArgs({
      mcpConfigPath: ctx.mcpConfigPath,
      allowedTools: ctx.allowedTools,
      disableBuiltinTools: this.opts.disableBuiltinTools,
      extraArgs: this.opts.extraArgs,
    });
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    return new Promise<{ pid: number }>((resolve, reject) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.opts.command, args, {
          cwd: ctx.cwd,
          env: buildClaudeChildEnv(),
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.child = child;

      child.once("spawn", () => {
        settled = true;
        this._running = true;
        this.expectedExit = false;
        resolve({ pid: child.pid ?? 0 });
      });
      child.once("error", (err) => {
        this._running = false;
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.opts.logger.error("Claude CLI process error", { error: err.message });
        }
      });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onStdout(chunk));

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.stderrBuffer += chunk;
        const lines = this.stderrBuffer.split(/\r?\n/);
        this.stderrBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.opts.logger.warn("claude.stderr", {
              sessionId: ctx.sessionId,
              line: truncate(line, 500),
            });
          }
        }
      });

      child.on("exit", (code, signal) => {
        this._running = false;
        this.child = null;
        if (this.stdoutBuffer.trim()) {
          this.handleOutputLine(this.stdoutBuffer, ctx.sessionId);
          this.stdoutBuffer = "";
        }
        const expected = this.expectedExit;
        for (const cb of this.exitCbs) {
          try {
            cb({ code, signal, expected });
          } catch (err) {
            this.opts.logger.warn("Session exit handler failed", { error: String(err) });
          }
        }
        this.resolveExit?.();
      });
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    // Bound buffering for pathological output without newlines.
    if (this.stdoutBuffer.length > 4 * 1024 * 1024) {
      this.stdoutBuffer = this.stdoutBuffer.slice(-1024 * 1024);
    }
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (line.trim()) this.handleOutputLine(line, this.currentSessionId ?? "");
    }
  }

  private currentSessionId: string | null = null;

  private handleOutputLine(line: string, sessionId: string): void {
    const event = normalizeClaudeStreamLine(line);
    if (!event) {
      this.opts.logger.warn("claude.non_json_output", { sessionId, preview: truncate(line, 200) });
      return;
    }
    this.emitEvent(event);
  }

  sendPrompt(text: string): void {
    const child = this.child;
    if (!child || !child.stdin.writable) throw new Error("Claude process is not running");
    // Claude Code streaming input mode accepts JSONL user messages on stdin.
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
    });
    child.stdin.write(line + "\n");
  }

  async stop(): Promise<void> {
    this.expectedExit = true;
    const child = this.child;
    if (!child || !child.pid) {
      this._running = false;
      return;
    }
    const pid = child.pid;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    killProcessTree(pid, "SIGTERM");
    const graceful = await Promise.race([
      (this.exitPromise ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000).unref?.()),
    ]);
    if (!graceful) {
      killProcessTree(pid, "SIGKILL");
      await Promise.race([
        this.exitPromise ?? Promise.resolve(),
        new Promise<void>((resolve) => setTimeout(resolve, 1000).unref?.()),
      ]);
    }
  }
}

/** Deterministic runner used for development and integration tests (CCP_CLAUDE_MOCK=1). */
export class MockClaudeRunner implements ClaudeRunner {
  private _running = false;
  private expected = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private eventCbs: Array<(event: Record<string, unknown>) => void> = [];
  private exitCbs: Array<(info: RunnerExitInfo) => void> = [];

  get running(): boolean {
    return this._running;
  }

  onEvent(cb: (event: Record<string, unknown>) => void): void {
    this.eventCbs.push(cb);
  }

  onExit(cb: (info: RunnerExitInfo) => void): void {
    this.exitCbs.push(cb);
  }

  async start(ctx: RunnerContext): Promise<{ pid: number }> {
    this._running = true;
    this.expected = false;
    queueMicrotask(() => {
      for (const cb of this.eventCbs) {
        cb({ type: "system", subtype: "init", sessionId: ctx.sessionId, model: "mock-claude" });
      }
    });
    return { pid: process.pid };
  }

  sendPrompt(text: string): void {
    if (!this._running) throw new Error("Mock Claude process is not running");
    const emit = (event: Record<string, unknown>) =>
      setTimeout(() => {
        this.timers.delete(timer);
        if (this._running) for (const cb of this.eventCbs) cb(event);
      }, 5);
    const timer = emit({
      type: "assistant",
      text: `[mock-claude] I received your prompt (${text.length} chars). Connect the real Claude Code CLI on the VPS for real responses.`,
      toolCalls: [],
    });
    this.timers.add(timer);
    const timer2 = emit({
      type: "result",
      subtype: "success",
      isError: false,
      result: "mock complete",
      durationMs: 10,
      numTurns: 1,
    });
    this.timers.add(timer2);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.expected = true;
    this._running = false;
    const info: RunnerExitInfo = { code: 0, signal: null, expected: true };
    for (const cb of this.exitCbs) cb(info);
  }
}

export function createRunner(opts: Parameters<RunnerFactory>[0], mock: boolean): ClaudeRunner {
  if (mock) return new MockClaudeRunner();
  return new ClaudeCliRunner(opts);
}
