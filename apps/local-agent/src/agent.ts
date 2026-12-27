import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountPublic, ApprovalRecord, PatchProposal, Platform } from "@ccp/shared-types";
import {
  accountLoginResponseSchema,
  pairingResponseSchema,
  type ServerMessage,
} from "@ccp/protocol";
import { createLogger, type Logger } from "@ccp/logging";
import { AgentConnection, type ConnectionStatus, type ControlRequestType } from "./connection.js";
import {
  AGENT_VERSION,
  loadAgentConfig,
  normalizeServerUrl,
  type AgentConfig,
  type AgentConfigOverrides,
} from "./config.js";
import { createCredentialStore, type CredentialStore } from "./credentials.js";
import { AgentError } from "./errors.js";
import { buildFsPolicy } from "./filesystem.js";
import { ApprovalManager } from "./approvals.js";
import { AgentOperations } from "./operations.js";
import { ProposalStore } from "./patch.js";
import { WorkspaceRegistry, type AgentWorkspace } from "./workspace.js";
import { LocalIpcServer } from "./ipc.js";

type PersistedAgentState = {
  version: 1;
  serverUrl: string | null;
  deviceId: string | null;
  deviceName: string;
  account?: AccountPublic | null;
};

export type AgentEvent = {
  type:
    | "snapshot"
    | "connection"
    | "approval"
    | "proposal"
    | "workspace"
    | "session"
    | "revoked"
    | "pair"
    | "login"
    | "logout"
    | "workspace-registered";
  data: unknown;
};

export type AgentSnapshot = {
  paired: boolean;
  connected: boolean;
  connection: ConnectionStatus;
  deviceId: string | null;
  deviceName: string;
  platform: Platform;
  vpsUrl: string | null;
  agentVersion: string;
  /** Signed-in account when the device was paired with username/password (null for legacy code pairing). */
  account: AccountPublic | null;
  pendingApprovals: number;
  approvals: ApprovalRecord[];
  workspaces: Array<ReturnType<LocalAgent["publicWorkspace"]>>;
  proposals: PatchProposal[];
};

export type LocalAgentOptions = {
  env?: NodeJS.ProcessEnv;
  config?: AgentConfigOverrides;
  credentialStore?: CredentialStore;
  logger?: Logger;
};

export class LocalAgent {
  readonly config: AgentConfig;
  readonly logger: Logger;
  readonly credentialStore: CredentialStore;
  readonly registry: WorkspaceRegistry;
  readonly approvals: ApprovalManager;
  readonly proposals: ProposalStore;
  readonly operations: AgentOperations;
  readonly connection: AgentConnection;

  private readonly stateFile: string;
  private serverUrl: string | null;
  private deviceId: string | null;
  private deviceName: string;
  private account: AccountPublic | null;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private ipcServer: LocalIpcServer | null = null;
  private ipcTokenValue: string | null = null;
  private _ipcPort: number | null = null;
  private started = false;

  constructor(options: LocalAgentOptions = {}) {
    const env = options.env ?? process.env;
    const config = loadAgentConfig(env, options.config ?? {});
    this.config = config;
    fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });
    this.stateFile = path.join(config.homeDir, "agent.json");
    this.logger =
      options.logger ??
      createLogger({
        name: "local-agent",
        level: config.logLevel,
      });

    const persisted = this.loadState();
    this.serverUrl = persisted?.serverUrl ?? config.serverUrl;
    this.deviceId = persisted?.deviceId ?? config.deviceId;
    this.deviceName = persisted?.deviceName ?? config.deviceName;
    this.account = persisted?.account ?? null;
    this.config.serverUrl = this.serverUrl;
    this.config.deviceId = this.deviceId;
    this.config.deviceName = this.deviceName;

    this.credentialStore = options.credentialStore ?? createCredentialStore(config);
    const clock = () => new Date();
    this.registry = new WorkspaceRegistry(config.homeDir, clock);
    const policy = buildFsPolicy(config.limits, config.exclusions);
    this.proposals = new ProposalStore({
      ttlMs: config.limits.proposalTtlMs,
      maxFileBytes: config.limits.maxReadBytes,
      exclusions: policy.exclusions,
      clock,
    });
    this.approvals = new ApprovalManager(clock);
    this.operations = new AgentOperations({
      registry: this.registry,
      policy,
      limits: config.limits,
      proposals: this.proposals,
      approvals: this.approvals,
      logger: this.logger.child({ component: "operations" }),
      onProposalsChanged: () => this.emit({ type: "proposal", data: this.proposals.list() }),
      onWorkspaceActivity: () => this.emit({ type: "snapshot", data: this.getSnapshot() }),
    });

    this.approvals.subscribe(() => {
      this.emit({ type: "approval", data: this.approvals.list() });
    });

    this.connection = new AgentConnection({
      config: this.config,
      logger: this.logger.child({ component: "connection" }),
      getServerUrl: () => this.serverUrl,
      getDeviceId: () => this.deviceId,
      getCredential: async (deviceId) => this.credentialStore.get(deviceId),
      onCredentialRevoked: async () => this.handleCredentialRevoked(),
      getWorkspacesForRegistration: () =>
        this.registry
          .list()
          .filter((w) => w.enabled)
          .map((w) => ({
            workspaceId: w.id,
            displayName: w.displayName,
            canonicalLocalPath: w.canonicalLocalPath,
          })),
      executeOperation: (operation, signal) => this.operations.execute(operation, signal),
      onStateChange: (status) => {
        this.emit({ type: "connection", data: status });
      },
      onSessionMessage: (msg) => this.handleSessionMessage(msg),
    });
  }

  // ----- lifecycle ---------------------------------------------------------

  get ipcPort(): number | null {
    return this._ipcPort;
  }

  get ipcToken(): string | null {
    return this.ipcTokenValue;
  }

  private loadOrCreateIpcToken(): string {
    const tokenFile = path.join(this.config.homeDir, "ipc-token");
    try {
      const existing = fs.readFileSync(tokenFile, "utf8").trim();
      if (existing.length >= 32) {
        try {
          fs.chmodSync(tokenFile, 0o600);
        } catch {
          /* ignore */
        }
        return existing;
      }
    } catch {
      /* create below */
    }
    const token = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(tokenFile, token, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tokenFile, 0o600);
    } catch {
      /* ignore */
    }
    return token;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.ipcTokenValue = this.loadOrCreateIpcToken();
    this.ipcServer = new LocalIpcServer({
      agent: this,
      host: this.config.ipc.host,
      port: this.config.ipc.port,
      token: this.ipcTokenValue,
      logger: this.logger.child({ component: "ipc" }),
    });
    const { port } = await this.ipcServer.listen();
    this._ipcPort = port;
    this.logger.info("Local agent IPC listening", { host: this.config.ipc.host, port });
    if (this.serverUrl && this.deviceId && this.config.autoConnect) {
      this.connection.start();
    }
  }

  async stop(): Promise<void> {
    this.connection.stop();
    this.approvals.cancelAll("Local agent stopped");
    if (this.ipcServer) {
      await this.ipcServer.close();
      this.ipcServer = null;
    }
    this.started = false;
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* ignore */
      }
    }
  }

  // ----- state -------------------------------------------------------------

  private loadState(): PersistedAgentState | null {
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.stateFile, "utf8"),
      ) as Partial<PersistedAgentState>;
      const serverUrl = typeof raw.serverUrl === "string" ? raw.serverUrl : null;
      const deviceId = typeof raw.deviceId === "string" ? raw.deviceId : null;
      const deviceName = typeof raw.deviceName === "string" ? raw.deviceName : os.hostname();
      let account: AccountPublic | null = null;
      const a = raw.account as Partial<AccountPublic> | null | undefined;
      if (
        a &&
        typeof a.id === "string" &&
        typeof a.username === "string" &&
        typeof a.displayName === "string" &&
        (a.role === "admin" || a.role === "user")
      ) {
        account = { id: a.id, username: a.username, displayName: a.displayName, role: a.role };
      }
      return { version: 1, serverUrl, deviceId, deviceName, account };
    } catch {
      return null;
    }
  }

  private persistState(): void {
    const state: PersistedAgentState = {
      version: 1,
      serverUrl: this.serverUrl,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      account: this.account,
    };
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  private async handleCredentialRevoked(): Promise<void> {
    const deviceId = this.deviceId;
    if (deviceId) {
      try {
        await this.credentialStore.delete(deviceId);
      } catch (err) {
        this.logger.warn("Failed to delete revoked credential from store", { error: String(err) });
      }
    }
    this.deviceId = null;
    this.serverUrl = null;
    this.account = null;
    this.config.deviceId = null;
    this.config.serverUrl = null;
    this.persistState();
    this.emit({ type: "revoked", data: { deviceId } });
    this.emit({ type: "snapshot", data: this.getSnapshot() });
  }

  // ----- pairing / account login / connection ------------------------------

  private async adoptIdentity(input: {
    serverUrl: string;
    deviceId: string;
    credential: string;
    deviceName: string;
    account: AccountPublic | null;
    eventType: "pair" | "login";
  }): Promise<{
    deviceId: string;
    deviceName: string;
    serverUrl: string;
    account: AccountPublic | null;
  }> {
    await this.credentialStore.set(input.deviceId, input.credential);

    // Drop any previous connection before switching identity.
    this.connection.stop();
    this.serverUrl = input.serverUrl;
    this.deviceId = input.deviceId;
    this.deviceName = input.deviceName;
    this.account = input.account;
    this.config.serverUrl = input.serverUrl;
    this.config.deviceId = input.deviceId;
    this.config.deviceName = input.deviceName;
    this.persistState();
    this.logger.info(input.eventType === "login" ? "Signed in" : "Device paired", {
      deviceId: input.deviceId,
      serverUrl: input.serverUrl,
      ...(input.account ? { username: input.account.username } : {}),
    });
    this.emit({
      type: input.eventType,
      data: {
        deviceId: input.deviceId,
        deviceName: input.deviceName,
        serverUrl: input.serverUrl,
        account: input.account,
      },
    });
    this.emit({ type: "snapshot", data: this.getSnapshot() });
    this.connection.reconnectWithNewIdentity();
    return {
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      serverUrl: input.serverUrl,
      account: input.account,
    };
  }

  /**
   * Signs this computer in with a server account (username + password). The
   * gateway verifies the password and returns a fresh, revocable device
   * credential; the password itself is never stored by the agent.
   */
  async login(input: {
    vpsUrl: string;
    username: string;
    password: string;
    displayName?: string;
  }): Promise<{
    deviceId: string;
    deviceName: string;
    serverUrl: string;
    account: AccountPublic | null;
  }> {
    let serverUrl: string;
    try {
      serverUrl = normalizeServerUrl(input.vpsUrl, this.config.allowInsecureHttp);
    } catch (err) {
      throw new AgentError(
        "INVALID_VPS_URL",
        err instanceof Error ? err.message : "Invalid VPS URL",
      );
    }
    const deviceName = (input.displayName?.trim() || os.hostname() || "computer").slice(0, 80);
    let response: Response;
    try {
      response = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: input.username.trim(),
          password: input.password,
          displayName: deviceName,
          platform: this.config.platform,
          agentVersion: AGENT_VERSION,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new AgentError(
        "LOGIN_UNREACHABLE",
        `Could not reach the VPS: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AgentError(
        "LOGIN_FAILED",
        `VPS returned an invalid response (HTTP ${response.status})`,
      );
    }
    if (!response.ok) {
      const errBody = body as { error?: { code?: string; message?: string } };
      throw new AgentError(
        errBody.error?.code ?? "LOGIN_FAILED",
        errBody.error?.message ?? `Sign-in failed (HTTP ${response.status})`,
      );
    }
    const parsed = accountLoginResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new AgentError("LOGIN_FAILED", "VPS returned an unexpected login response");
    }
    const data = parsed.data;
    return this.adoptIdentity({
      serverUrl,
      deviceId: data.deviceId,
      credential: data.credential,
      deviceName,
      account: data.account,
      eventType: "login",
    });
  }

  async pair(input: { vpsUrl: string; code: string; displayName?: string }): Promise<{
    deviceId: string;
    deviceName: string;
    serverUrl: string;
  }> {
    let serverUrl: string;
    try {
      serverUrl = normalizeServerUrl(input.vpsUrl, this.config.allowInsecureHttp);
    } catch (err) {
      throw new AgentError(
        "INVALID_VPS_URL",
        err instanceof Error ? err.message : "Invalid VPS URL",
      );
    }
    const deviceName = (input.displayName?.trim() || os.hostname() || "computer").slice(0, 80);
    let response: Response;
    try {
      response = await fetch(`${serverUrl}/api/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: input.code.trim(),
          displayName: deviceName,
          platform: this.config.platform,
          agentVersion: AGENT_VERSION,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new AgentError(
        "PAIRING_UNREACHABLE",
        `Could not reach the VPS: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AgentError(
        "PAIRING_FAILED",
        `VPS returned an invalid response (HTTP ${response.status})`,
      );
    }
    if (!response.ok) {
      const errBody = body as { error?: { code?: string; message?: string } };
      throw new AgentError(
        errBody.error?.code ?? "PAIRING_FAILED",
        errBody.error?.message ?? `Pairing failed (HTTP ${response.status})`,
      );
    }
    const parsed = pairingResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new AgentError("PAIRING_FAILED", "VPS returned an unexpected pairing response");
    }
    const data = parsed.data;
    const adopted = await this.adoptIdentity({
      serverUrl,
      deviceId: data.deviceId,
      credential: data.credential,
      deviceName,
      account: null,
      eventType: "pair",
    });
    return {
      deviceId: adopted.deviceId,
      deviceName: adopted.deviceName,
      serverUrl: adopted.serverUrl,
    };
  }

  /**
   * Signs this computer out locally: forgets the device identity and drops the
   * stored device credential. The device record on the server can still be
   * revoked from the admin site until then.
   */
  async logout(): Promise<{ wasPaired: boolean }> {
    const priorDeviceId = this.deviceId;
    const wasPaired = Boolean(priorDeviceId || this.serverUrl);
    this.connection.stop();
    if (priorDeviceId) {
      try {
        await this.credentialStore.delete(priorDeviceId);
      } catch (err) {
        this.logger.warn("Failed to delete credential during sign-out", { error: String(err) });
      }
    }
    this.serverUrl = null;
    this.deviceId = null;
    this.account = null;
    this.config.serverUrl = null;
    this.config.deviceId = null;
    this.persistState();
    this.emit({ type: "logout", data: { deviceId: priorDeviceId } });
    this.emit({ type: "snapshot", data: this.getSnapshot() });
    return { wasPaired };
  }

  connect(): void {
    if (!this.serverUrl || !this.deviceId) {
      throw new AgentError("NOT_PAIRED", "Pair this device with the VPS first");
    }
    this.connection.start();
  }

  disconnect(): void {
    this.connection.stop();
  }

  async control<T = unknown>(
    type: ControlRequestType,
    payload: Record<string, unknown>,
  ): Promise<T> {
    return this.connection.sendControl<T>(type, payload);
  }

  getConnectionStatus(): ConnectionStatus {
    return this.connection.getStatus();
  }

  // ----- workspaces --------------------------------------------------------

  publicWorkspace(ws: AgentWorkspace): {
    workspaceId: string;
    displayName: string;
    canonicalLocalPath: string;
    enabled: boolean;
    createdAt: string;
    lastSeenAt: string | null;
    tasks: AgentWorkspace["tasks"];
  } {
    return {
      workspaceId: ws.id,
      displayName: ws.displayName,
      canonicalLocalPath: ws.canonicalLocalPath,
      enabled: ws.enabled,
      createdAt: ws.createdAt,
      lastSeenAt: ws.lastSeenAt,
      tasks: ws.tasks,
    };
  }

  listWorkspacesPublic(): Array<ReturnType<LocalAgent["publicWorkspace"]>> {
    return this.registry.list().map((w) => this.publicWorkspace(w));
  }

  async registerWorkspace(
    folderPath: string,
    displayName?: string,
  ): Promise<ReturnType<LocalAgent["publicWorkspace"]>> {
    const ws = await this.registry.register(folderPath, displayName);
    this.emit({ type: "workspace", data: this.listWorkspacesPublic() });
    try {
      await this.connection.registerWorkspace({
        workspaceId: ws.id,
        displayName: ws.displayName,
        canonicalLocalPath: ws.canonicalLocalPath,
      });
    } catch (err) {
      // Keep the local registration; it will be synchronised on the next connection.
      this.logger.warn("Workspace registered locally but not acknowledged by VPS", {
        workspaceId: ws.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.emit({ type: "snapshot", data: this.getSnapshot() });
    return this.publicWorkspace(ws);
  }

  unregisterWorkspace(workspaceId: string): boolean {
    const removed = this.registry.unregister(workspaceId);
    if (!removed) return false;
    this.proposals.removeForWorkspace(workspaceId);
    this.approvals.cancelForWorkspace(workspaceId, "Workspace was unregistered");
    this.connection.unregisterWorkspace(workspaceId);
    this.emit({ type: "workspace", data: this.listWorkspacesPublic() });
    this.emit({ type: "snapshot", data: this.getSnapshot() });
    return true;
  }

  // ----- approvals / proposals --------------------------------------------

  decideApproval(
    approvalId: string,
    decision: "approve" | "deny",
    reason?: string,
  ): ApprovalRecord {
    const record = this.approvals.decide(approvalId, decision, reason);
    this.emit({ type: "snapshot", data: this.getSnapshot() });
    return record;
  }

  getProposal(proposalId: string): PatchProposal {
    return this.proposals.getPublic(proposalId);
  }

  // ----- snapshot ----------------------------------------------------------

  getSnapshot(): AgentSnapshot {
    const connection = this.getConnectionStatus();
    return {
      paired: Boolean(this.serverUrl && this.deviceId),
      connected: connection.state === "connected",
      connection,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.config.platform,
      vpsUrl: this.serverUrl,
      agentVersion: AGENT_VERSION,
      account: this.account,
      pendingApprovals: this.approvals.pendingCount(),
      approvals: this.approvals.list(),
      workspaces: this.listWorkspacesPublic(),
      proposals: this.proposals.list(),
    };
  }

  private handleSessionMessage(msg: ServerMessage): void {
    if (msg.type === "session.status" || msg.type === "session.event") {
      this.emit({ type: "session", data: msg });
    } else if (msg.type === "server.error") {
      this.logger.warn("Server error message", {
        code: msg.payload.code,
        message: msg.payload.message,
      });
    }
  }
}
