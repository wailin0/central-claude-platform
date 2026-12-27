import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_MCP_TOOLS,
  type Session,
  type SessionContext,
  type SessionState,
  type Workspace,
} from "@ccp/shared-types";
import { createLogger, type Logger } from "@ccp/logging";
import { timingSafeEqualStrings } from "../auth.js";
import type { ServerConfig } from "../config.js";
import type { MetadataStore } from "../db.js";
import { GatewayError } from "../errors.js";
import {
  createRunner,
  extractStreamUsage,
  type ClaudeRunner,
  type RunnerExitInfo,
  type RunnerFactory,
  type TokenUsage,
} from "./runner.js";

export type SessionTransport = {
  isDeviceReady(deviceId: string): boolean;
  sendSessionStatus(deviceId: string, session: Session): void;
  sendSessionEvent(
    deviceId: string,
    msg: { sessionId: string; seq: number; event: Record<string, unknown> },
  ): void;
};

type Runtime = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  runner: ClaudeRunner;
  bridgeToken: string;
  allowedTools: Set<string>;
  runtimeDir: string;
  mcpConfigPath: string;
  seq: number;
  stopping: boolean;
  /** Usage attribution state for the in-flight turn. */
  model: string | null;
  turnInputChars: number;
  turnOutputChars: number;
  turnAssistantUsage: TokenUsage[];
  turnAssistantModel: string | null;
};

function sumUsage(list: TokenUsage[]): TokenUsage {
  return list.reduce<TokenUsage>(
    (acc, u) => ({
      inputTokens: acc.inputTokens + u.inputTokens,
      outputTokens: acc.outputTokens + u.outputTokens,
      cacheCreationInputTokens: acc.cacheCreationInputTokens + u.cacheCreationInputTokens,
      cacheReadInputTokens: acc.cacheReadInputTokens + u.cacheReadInputTokens,
    }),
    { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  );
}

export type SessionManagerOptions = {
  store: MetadataStore;
  config: ServerConfig;
  transport: SessionTransport;
  logger?: Logger;
  runnerFactory?: RunnerFactory;
};

export type HistoryEntry = {
  ts: string;
  type: "user_prompt" | "event" | "lifecycle";
  text?: string;
  event?: Record<string, unknown>;
  detail?: string;
};

export class SessionManager {
  private readonly store: MetadataStore;
  private readonly config: ServerConfig;
  private readonly transport: SessionTransport;
  private readonly logger: Logger;
  private readonly runnerFactory: RunnerFactory;
  private readonly runtimes = new Map<string, Runtime>();

  constructor(opts: SessionManagerOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.transport = opts.transport;
    this.logger = opts.logger ?? createLogger({ name: "sessions", level: opts.config.logLevel });
    const mock = opts.config.claude.mock;
    this.runnerFactory =
      opts.runnerFactory ?? ((args) => createRunner({ ...args, logger: args.logger }, mock));
  }

  private now(): string {
    return (this.config.clock?.() ?? new Date()).toISOString();
  }

  private audit(input: {
    actorType: "owner" | "device" | "system";
    actorId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    outcome: "allowed" | "denied" | "failed";
    details?: Record<string, unknown>;
  }): void {
    try {
      this.store.insertAudit(input, this.now());
    } catch (err) {
      this.logger.warn("Failed to write audit event", { action: input.action, error: String(err) });
    }
  }

  private setState(
    session: Session,
    patch: {
      state: SessionState;
      lastError?: string | null;
      processId?: number | null;
      title?: string;
    },
  ): Session {
    const updated = this.store.updateSession(session.id, {
      state: patch.state,
      updatedAt: this.now(),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.processId !== undefined ? { processId: patch.processId } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
    });
    const next = updated ?? session;
    this.transport.sendSessionStatus(next.deviceId, next);
    return next;
  }

  private appendLog(session: Session, entry: HistoryEntry): void {
    try {
      fs.mkdirSync(path.dirname(session.logPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(session.logPath, JSON.stringify(entry) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      this.logger.warn("Failed to append session log", {
        sessionId: session.id,
        error: String(err),
      });
    }
  }

  requireOwnedSession(sessionId: string, deviceId: string): Session {
    const session = this.store.getSession(sessionId);
    if (!session || session.deviceId !== deviceId) {
      // Do not reveal whether another device's session exists.
      throw new GatewayError("SESSION_NOT_FOUND", "Session not found", 404);
    }
    return session;
  }

  listSessions(deviceId: string): Session[] {
    return this.store.listSessionsByDevice(deviceId);
  }

  async createSession(deviceId: string, workspaceId: string, title?: string): Promise<Session> {
    const device = this.store.getDevice(deviceId);
    if (!device || device.revokedAt) {
      throw new GatewayError("DEVICE_REVOKED", "Device is not authorised", 403);
    }
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace || workspace.deviceId !== deviceId) {
      throw new GatewayError(
        "WORKSPACE_NOT_FOUND",
        "Workspace is not registered for this device",
        404,
      );
    }
    if (!workspace.enabled) {
      throw new GatewayError("WORKSPACE_DISABLED", "Workspace is disabled", 409);
    }
    const id = crypto.randomUUID();
    const now = this.now();
    const logPath = path.join(this.config.dataDir, "logs", "sessions", `${id}.jsonl`);
    const session: Session = {
      id,
      deviceId,
      workspaceId,
      title: title?.trim() || `${workspace.displayName} session`,
      state: "creating",
      createdAt: now,
      updatedAt: now,
      processId: null,
      logPath,
      lastError: null,
    };
    this.store.insertSession(session);
    this.audit({
      actorType: "device",
      actorId: deviceId,
      action: "session.create",
      resourceType: "session",
      resourceId: id,
      outcome: "allowed",
      details: { workspaceId },
    });
    this.transport.sendSessionStatus(deviceId, session);
    const started = await this.startProcess(session);
    return started ?? this.store.getSession(id) ?? session;
  }

  private mcpConfigFor(session: Session, bridgeToken: string): string {
    return JSON.stringify(
      {
        mcpServers: {
          "local-workspace": {
            type: "stdio",
            command: process.execPath,
            args: [this.config.claude.mcpBridgeEntry],
            env: {
              CCP_SESSION_ID: session.id,
              CCP_BRIDGE_TOKEN: bridgeToken,
              CCP_IPC_SOCKET: this.config.ipcSocketPath,
            },
          },
        },
      },
      null,
      2,
    );
  }

  private async startProcess(session: Session): Promise<Session | null> {
    if (this.runtimes.has(session.id)) return this.store.getSession(session.id) ?? session;
    if (!this.transport.isDeviceReady(session.deviceId)) {
      if (session.state !== "waiting_for_agent") {
        return this.setState(session, { state: "waiting_for_agent" });
      }
      return session;
    }

    const runtimeDir = path.join(this.config.dataDir, "sessions", session.id);
    const mcpConfigPath = path.join(runtimeDir, "session-mcp.json");
    const bridgeToken = crypto.randomBytes(24).toString("hex");
    const allowedTools = new Set<string>(DEFAULT_MCP_TOOLS);

    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(mcpConfigPath, this.mcpConfigFor(session, bridgeToken), {
      encoding: "utf8",
      mode: 0o600,
    });

    const runner = this.runnerFactory({
      sessionId: session.id,
      logger: this.logger.child({ sessionId: session.id }),
      command: this.config.claude.bin,
      disableBuiltinTools: this.config.claude.disableBuiltinTools,
      extraArgs: this.config.claude.extraArgs,
    });

    const runtime: Runtime = {
      sessionId: session.id,
      deviceId: session.deviceId,
      workspaceId: session.workspaceId,
      runner,
      bridgeToken,
      allowedTools,
      runtimeDir,
      mcpConfigPath,
      seq: 0,
      stopping: false,
      model: null,
      turnInputChars: 0,
      turnOutputChars: 0,
      turnAssistantUsage: [],
      turnAssistantModel: null,
    };
    this.runtimes.set(session.id, runtime);

    runner.onEvent((event) => this.handleRunnerEvent(session.id, event));
    runner.onExit((info) => this.handleRunnerExit(session.id, runner, info));

    try {
      const { pid } = await runner.start({
        sessionId: session.id,
        cwd: runtimeDir,
        mcpConfigPath,
        bridgeToken,
        ipcSocketPath: this.config.ipcSocketPath,
        allowedTools: [...allowedTools],
        mcpBridgeEntry: this.config.claude.mcpBridgeEntry,
      });
      const currentRuntime = this.runtimes.get(session.id);
      const current = this.store.getSession(session.id);
      if (!current) return null;
      if (currentRuntime !== runtime || runtime.stopping) {
        // Session was stopped while the process was starting.
        await runner.stop().catch(() => {});
        return this.store.getSession(session.id) ?? current;
      }
      const nextState: SessionState =
        current.state === "creating" || current.state === "waiting_for_agent"
          ? "idle"
          : current.state;
      const logEntry: HistoryEntry = {
        ts: this.now(),
        type: "lifecycle",
        detail: `claude process started (pid ${pid})`,
      };
      this.appendLog(current, logEntry);
      this.audit({
        actorType: "system",
        actorId: "session-manager",
        action: "session.start",
        resourceType: "session",
        resourceId: session.id,
        outcome: "allowed",
        details: { pid, workspaceId: session.workspaceId },
      });
      return this.setState(current, { state: nextState, processId: pid, lastError: null });
    } catch (err) {
      this.logger.error("Failed to start Claude process", {
        sessionId: session.id,
        error: String(err),
      });
      if (this.runtimes.get(session.id) === runtime) {
        this.runtimes.delete(session.id);
      }
      this.cleanupRuntimeDir(runtimeDir);
      const current = this.store.getSession(session.id);
      if (!current) return null;
      this.audit({
        actorType: "system",
        actorId: "session-manager",
        action: "session.start",
        resourceType: "session",
        resourceId: session.id,
        outcome: "failed",
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      return this.setState(current, {
        state: "failed",
        processId: null,
        lastError: err instanceof Error ? err.message : "Failed to start Claude process",
      });
    }
  }

  private cleanupRuntimeDir(runtimeDir: string): void {
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  private recordTurnUsage(
    runtime: Runtime,
    session: Session,
    event: Record<string, unknown>,
  ): void {
    const resetTurn = () => {
      runtime.turnInputChars = 0;
      runtime.turnOutputChars = 0;
      runtime.turnAssistantUsage = [];
      runtime.turnAssistantModel = null;
    };

    const resultUsage = extractStreamUsage(event.usage);
    let usage: TokenUsage | null = resultUsage;
    let source = "claude-result";
    let estimated = false;

    if (!usage && runtime.turnAssistantUsage.length > 0) {
      // The final result omitted aggregate usage; sum the per-call usage that
      // Claude reported on its assistant messages instead of guessing.
      usage = sumUsage(runtime.turnAssistantUsage);
      source = "claude-assistant";
    }
    if (!usage) {
      // No token counters were reported by the CLI (e.g. mock runner or an older
      // build). Record a clearly-labelled rough estimate (~4 chars per token).
      usage = {
        inputTokens: Math.ceil(runtime.turnInputChars / 4),
        outputTokens: Math.ceil(runtime.turnOutputChars / 4),
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      };
      source = "estimated";
      estimated = true;
    }

    const model =
      (typeof event.model === "string" && event.model) ||
      runtime.model ||
      runtime.turnAssistantModel ||
      null;
    const costUsd =
      typeof event.totalCostUsd === "number" && Number.isFinite(event.totalCostUsd)
        ? event.totalCostUsd
        : null;
    const device = this.store.getDevice(session.deviceId);
    try {
      this.store.insertUsageEvent({
        accountId: device?.userId ?? null,
        deviceId: session.deviceId,
        sessionId: session.id,
        createdAt: this.now(),
        model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationTokens: usage.cacheCreationInputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        costUsd,
        estimated,
        source,
      });
    } catch (err) {
      this.logger.warn("Failed to record usage event", {
        sessionId: session.id,
        error: String(err),
      });
    }
    resetTurn();
  }

  private handleRunnerEvent(sessionId: string, event: Record<string, unknown>): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    const session = this.store.getSession(sessionId);
    if (!session) return;

    if (event.type === "system") {
      if (typeof event.model === "string" && event.model) runtime.model = event.model;
    } else if (event.type === "assistant") {
      if (typeof event.text === "string") runtime.turnOutputChars += event.text.length;
      if (Array.isArray(event.toolCalls)) runtime.turnOutputChars += event.toolCalls.length * 16;
      if (typeof event.model === "string" && event.model) {
        runtime.model = event.model;
        runtime.turnAssistantModel = event.model;
      }
      const assistantUsage = extractStreamUsage(event.usage);
      if (assistantUsage) runtime.turnAssistantUsage.push(assistantUsage);
    }

    const seq = runtime.seq++;
    this.appendLog(session, { ts: this.now(), type: "event", event });
    this.transport.sendSessionEvent(session.deviceId, { sessionId, seq, event });

    if (event.type === "result") {
      this.recordTurnUsage(runtime, session, event);
      if (!runtime.stopping && session.state === "running") {
        this.setState(session, { state: "idle" });
      }
    }
  }

  private handleRunnerExit(sessionId: string, runner: ClaudeRunner, info: RunnerExitInfo): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.runner !== runner) return;
    this.runtimes.delete(sessionId);
    this.cleanupRuntimeDir(runtime.runtimeDir);

    const current = this.store.getSession(sessionId);
    if (!current) return;
    const expected = runtime.stopping || info.expected;
    const lastError = expected
      ? null
      : `Claude process exited unexpectedly (code ${info.code ?? "null"}${info.signal ? `, signal ${info.signal}` : ""})`;
    const session = this.store.getSession(sessionId) ?? current;
    this.appendLog(session, {
      ts: this.now(),
      type: "lifecycle",
      detail: expected
        ? "claude process stopped"
        : `claude process exited unexpectedly (code ${info.code ?? "null"})`,
    });
    this.audit({
      actorType: "system",
      actorId: "session-manager",
      action: "session.exit",
      resourceType: "session",
      resourceId: sessionId,
      outcome: expected ? "allowed" : "failed",
      details: { code: info.code, signal: info.signal, expected },
    });
    this.setState(current, {
      state: expected ? "stopped" : "failed",
      processId: null,
      lastError: current.lastError && expected && runtime.stopping ? current.lastError : lastError,
    });
  }

  async prompt(sessionId: string, deviceId: string, text: string): Promise<{ accepted: true }> {
    const session = this.requireOwnedSession(sessionId, deviceId);
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || !runtime.runner.running) {
      throw new GatewayError(
        "SESSION_NOT_RUNNING",
        "Session has no running Claude process. Resume the session first.",
        409,
      );
    }
    if (runtime.stopping || session.state === "stopping") {
      throw new GatewayError("SESSION_STOPPING", "Session is stopping", 409);
    }
    if (!this.transport.isDeviceReady(session.deviceId)) {
      throw new GatewayError("AGENT_NOT_CONNECTED", "The local agent is not connected", 503);
    }
    if (session.state !== "idle" && session.state !== "running") {
      throw new GatewayError("INVALID_SESSION_STATE", `Session is ${session.state}`, 409);
    }
    this.appendLog(session, { ts: this.now(), type: "user_prompt", text });
    if (session.state !== "running") {
      this.setState(session, { state: "running" });
    }
    try {
      runtime.runner.sendPrompt(text);
      runtime.turnInputChars += text.length;
    } catch (err) {
      this.audit({
        actorType: "device",
        actorId: deviceId,
        action: "session.prompt",
        resourceType: "session",
        resourceId: sessionId,
        outcome: "failed",
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      throw new GatewayError(
        "PROCESS_WRITE_FAILED",
        "Could not deliver prompt to the Claude process",
        502,
      );
    }
    this.audit({
      actorType: "device",
      actorId: deviceId,
      action: "session.prompt",
      resourceType: "session",
      resourceId: sessionId,
      outcome: "allowed",
      details: { chars: text.length },
    });
    return { accepted: true };
  }

  async resume(sessionId: string, deviceId: string): Promise<Session> {
    const session = this.requireOwnedSession(sessionId, deviceId);
    const runtime = this.runtimes.get(sessionId);
    if (runtime && runtime.runner.running) return session;
    if (session.state === "stopping") {
      throw new GatewayError("SESSION_STOPPING", "Session is stopping", 409);
    }
    if (session.state === "stopped" || session.state === "failed") {
      const reset = this.setState(session, { state: "creating", lastError: null, processId: null });
      const started = await this.startProcess(reset);
      return started ?? this.store.getSession(sessionId) ?? reset;
    }
    const started = await this.startProcess(session);
    return started ?? this.store.getSession(sessionId) ?? session;
  }

  async stop(sessionId: string, deviceId: string): Promise<Session> {
    const session = this.requireOwnedSession(sessionId, deviceId);
    return this.stopInternal(session);
  }

  private async stopInternal(session: Session): Promise<Session> {
    const runtime = this.runtimes.get(session.id);
    if (!runtime) {
      const current = this.store.getSession(session.id) ?? session;
      if (current.state !== "stopped") {
        this.audit({
          actorType: "device",
          actorId: current.deviceId,
          action: "session.stop",
          resourceType: "session",
          resourceId: current.id,
          outcome: "allowed",
          details: {},
        });
        return this.setState(current, { state: "stopped", processId: null });
      }
      return current;
    }
    runtime.stopping = true;
    this.audit({
      actorType: "device",
      actorId: session.deviceId,
      action: "session.stop",
      resourceType: "session",
      resourceId: session.id,
      outcome: "allowed",
      details: {},
    });
    const current = this.store.getSession(session.id) ?? session;
    if (current.state !== "stopping") this.setState(current, { state: "stopping" });
    try {
      await runtime.runner.stop();
    } catch (err) {
      this.logger.warn("Error while stopping runner", {
        sessionId: session.id,
        error: String(err),
      });
    }
    // The exit handler normally updates state; make sure it is settled.
    if (this.runtimes.get(session.id) === runtime) {
      this.runtimes.delete(session.id);
      this.cleanupRuntimeDir(runtime.runtimeDir);
      const after = this.store.getSession(session.id) ?? current;
      if (after.state !== "stopped") {
        return this.setState(after, { state: "stopped", processId: null });
      }
    }
    return this.store.getSession(session.id) ?? current;
  }

  async stopAllForDevice(deviceId: string, reason: string): Promise<void> {
    const sessions = this.store.listSessionsByDevice(deviceId);
    await Promise.all(
      sessions.map(async (s) => {
        if (
          this.runtimes.has(s.id) ||
          ["creating", "running", "idle", "waiting_for_agent", "stopping"].includes(s.state)
        ) {
          const current = this.store.getSession(s.id) ?? s;
          this.store.updateSession(s.id, { lastError: reason, updatedAt: this.now() });
          await this.stopInternal(current);
        }
      }),
    );
  }

  async onDeviceConnected(deviceId: string): Promise<void> {
    const sessions = this.store.listSessionsByDevice(deviceId);
    for (const session of sessions) {
      if (session.state === "waiting_for_agent" && !this.runtimes.has(session.id)) {
        await this.startProcess(session);
      }
    }
  }

  authenticateBridge(sessionId: string, token: string): SessionContext | null {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return null;
    if (!token || !timingSafeEqualStrings(token, runtime.bridgeToken)) return null;
    return {
      sessionId,
      deviceId: runtime.deviceId,
      workspaceId: runtime.workspaceId,
      allowedTools: new Set(runtime.allowedTools),
    };
  }

  hasRuntime(sessionId: string): boolean {
    return this.runtimes.has(sessionId);
  }

  history(sessionId: string, deviceId: string, limit = 200): { events: HistoryEntry[] } {
    const session = this.requireOwnedSession(sessionId, deviceId);
    return { events: this.readLog(session, limit) };
  }

  logs(
    sessionId: string,
    deviceId: string,
    maxBytes = 128 * 1024,
  ): { content: string; truncated: boolean } {
    const session = this.requireOwnedSession(sessionId, deviceId);
    try {
      const buf = fs.readFileSync(session.logPath);
      const truncated = buf.byteLength > maxBytes;
      const slice = truncated ? buf.subarray(buf.byteLength - maxBytes) : buf;
      return { content: slice.toString("utf8"), truncated };
    } catch {
      return { content: "", truncated: false };
    }
  }

  private readLog(session: Session, limit: number): HistoryEntry[] {
    try {
      const raw = fs.readFileSync(session.logPath, "utf8");
      const out: HistoryEntry[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as HistoryEntry);
        } catch {
          /* skip corrupt line */
        }
      }
      return out.slice(-limit);
    } catch {
      return [];
    }
  }

  /** Applies configured transcript/audit/pairing-code retention. Returns counts removed. */
  runRetention(): { transcriptsDeleted: number; auditDeleted: number; pairingCodesPurged: number } {
    const nowMs = (this.config.clock?.() ?? new Date()).getTime();
    const transcriptCutoff = nowMs - this.config.retention.transcriptDays * 86_400_000;
    const auditCutoffIso = new Date(
      nowMs - this.config.retention.auditDays * 86_400_000,
    ).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    let transcriptsDeleted = 0;
    for (const session of this.store.listAllSessions()) {
      if (this.runtimes.has(session.id)) continue;
      const updatedMs = Date.parse(session.updatedAt);
      if (Number.isFinite(updatedMs) && updatedMs < transcriptCutoff) {
        try {
          if (fs.existsSync(session.logPath)) {
            fs.unlinkSync(session.logPath);
            transcriptsDeleted++;
          }
        } catch (err) {
          this.logger.warn("Failed to delete expired transcript", {
            sessionId: session.id,
            error: String(err),
          });
        }
      }
    }
    const auditDeleted = this.store.purgeAuditBefore(auditCutoffIso);
    const pairingCodesPurged = this.store.purgePairingCodes(nowIso);
    const usageEventsPurged = this.store.purgeUsageBefore(auditCutoffIso);
    this.store.purgeAccountSessions(nowIso);
    if (transcriptsDeleted || auditDeleted || pairingCodesPurged || usageEventsPurged) {
      this.logger.info("Retention sweep completed", {
        transcriptsDeleted,
        auditDeleted,
        pairingCodesPurged,
        usageEventsPurged,
      });
    }
    return { transcriptsDeleted, auditDeleted, pairingCodesPurged };
  }

  async shutdown(): Promise<void> {
    const entries = [...this.runtimes.values()];
    await Promise.allSettled(
      entries.map(async (runtime) => {
        runtime.stopping = true;
        try {
          await runtime.runner.stop();
        } catch {
          /* ignore */
        }
        this.runtimes.delete(runtime.sessionId);
        this.cleanupRuntimeDir(runtime.runtimeDir);
        const session = this.store.getSession(runtime.sessionId);
        if (session) {
          this.store.updateSession(session.id, {
            state: "stopped",
            processId: null,
            updatedAt: this.now(),
          });
        }
      }),
    );
  }
}

export type { Workspace };
