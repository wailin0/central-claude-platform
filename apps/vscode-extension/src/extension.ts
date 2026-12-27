import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentClient, adminRequest, isUuid, type AgentSnapshot } from "./client";

type SessionLike = {
  id: string;
  workspaceId: string;
  title: string;
  state: string;
  updatedAt: string;
  lastError: string | null;
};

type ApprovalLike = {
  approvalId: string;
  kind: string;
  summary: string;
  workspaceName: string;
  expiresAt: string;
  state: string;
  patch?: { path: string; diff: string; proposalId: string };
  task?: {
    label: string;
    command: string;
    args: string[];
    cwdLabel: string;
    mayModifyFiles: boolean;
    timeoutMs: number;
    expectedSideEffects: string;
  };
};

type UiEntry = {
  role: "user" | "assistant" | "tool" | "system" | "error";
  text: string;
  toolCalls?: string[];
};

type UiState = {
  snapshot: AgentSnapshot | null;
  sessions: SessionLike[];
  activeSessionId: string | null;
  transcript: UiEntry[];
  selectedWorkspaceId: string | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  pendingApprovals: ApprovalLike[];
};

const MAX_TRANSCRIPT = 500;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

export class CentralClaudeController {
  readonly client: AgentClient;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly output: vscode.OutputChannel;
  private view: ChatViewProvider | null = null;
  private disposer: (() => void) | null = null;
  private snapshot: AgentSnapshot | null = null;
  private sessions: SessionLike[] = [];
  private transcript: UiEntry[] = [];
  private activeSessionId: string | null = null;
  private selectedWorkspaceId: string | null = null;
  private busy = false;
  private error: string | null = null;
  private notice: string | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    const config = () => vscode.workspace.getConfiguration("centralClaude");
    this.client = new AgentClient(
      () => config().get<string>("agentUrl", "http://127.0.0.1:43110"),
      () => config().get<string>("agentHome", "~/.central-claude-agent"),
    );
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
    this.statusBar.command = "centralClaude.chatView.focus";
    this.output = vscode.window.createOutputChannel("Central Claude");
    this.updateStatusBar();
  }

  start(): vscode.Disposable[] {
    this.statusBar.show();
    this.disposer = this.client.subscribe(
      (type, data) => this.handleAgentEvent(type, data),
      (message) => {
        this.snapshot = null;
        this.sessions = [];
        this.setError(message);
      },
    );
    void this.refreshAll(true);
    return [this.statusBar, this.output, new vscode.Disposable(() => this.disposer?.())];
  }

  attachView(view: ChatViewProvider | null): void {
    this.view = view;
    if (view) {
      this.postState();
      void this.refreshAll(false);
    }
  }

  private currentState(): UiState {
    const approvals = ((this.snapshot?.approvals ?? []) as unknown as ApprovalLike[]).filter(
      (a) => a.state === "pending",
    );
    return {
      snapshot: this.snapshot,
      sessions: this.sessions,
      activeSessionId: this.activeSessionId,
      transcript: this.transcript.slice(-MAX_TRANSCRIPT),
      selectedWorkspaceId: this.selectedWorkspaceId,
      busy: this.busy,
      error: this.error,
      notice: this.notice,
      pendingApprovals: approvals,
    };
  }

  postState(): void {
    this.view?.postState(this.currentState());
  }

  setError(message: string | null): void {
    this.error = message;
    this.postState();
  }

  private updateStatusBar(): void {
    const snap = this.snapshot;
    if (!snap) {
      this.statusBar.text = "$(circle-outline) Central Claude";
      this.statusBar.tooltip = "Local agent not connected";
      return;
    }
    if (!snap.paired) {
      this.statusBar.text = "$(link) Central Claude: unpaired";
      this.statusBar.tooltip = "Pair this device with the VPS";
      return;
    }
    if (snap.connected) {
      const who = snap.account ? ` (${snap.account.username})` : "";
      this.statusBar.text = `$(circle-filled) Central Claude: ${snap.deviceName}`;
      this.statusBar.tooltip = `Connected to ${snap.vpsUrl} as ${snap.deviceName}${who}${snap.pendingApprovals ? ` — ${snap.pendingApprovals} approval(s) pending` : ""}`;
    } else {
      this.statusBar.text = "$(sync~spin) Central Claude: connecting";
      this.statusBar.tooltip = `Connection: ${snap.connection.state}${snap.connection.lastError ? ` (${snap.connection.lastError})` : ""}`;
    }
  }

  async refreshSnapshot(): Promise<void> {
    try {
      const snap = await this.client.getSnapshot();
      this.applySnapshot(snap);
      if (this.error && /not running|not reachable|token is unavailable/i.test(this.error))
        this.error = null;
    } catch (err) {
      this.snapshot = null;
      this.sessions = [];
      this.activeSessionId = null;
      this.error = errorMessage(err);
    }
    this.updateStatusBar();
    this.postState();
  }

  private applySnapshot(snap: AgentSnapshot): void {
    this.snapshot = snap;
    const workspaces = (snap.workspaces ?? []) as Array<{ workspaceId: string; enabled: boolean }>;
    const selected = workspaces.find(
      (w) => w.workspaceId === this.selectedWorkspaceId && w.enabled,
    );
    if (!selected) {
      this.selectedWorkspaceId = workspaces.find((w) => w.enabled)?.workspaceId ?? null;
    }
    if (!snap.connected) {
      this.sessions = [];
      if (this.activeSessionId) {
        this.activeSessionId = null;
        this.transcript = [];
      }
    }
    this.updateStatusBar();
  }

  async refreshSessions(): Promise<void> {
    if (!this.snapshot?.connected) {
      this.sessions = [];
      return;
    }
    try {
      const sessions = await this.client.request<SessionLike[]>("session.list", {});
      this.sessions = Array.isArray(sessions) ? sessions : [];
      if (this.activeSessionId && !this.sessions.some((s) => s.id === this.activeSessionId)) {
        this.activeSessionId = null;
        this.transcript = [];
      }
    } catch (err) {
      this.error = errorMessage(err);
    }
    this.postState();
  }

  async refreshAll(initial: boolean): Promise<void> {
    await this.refreshSnapshot();
    if (this.snapshot?.connected) {
      await this.refreshSessions();
      if (!initial && this.activeSessionId) await this.loadHistory(this.activeSessionId, false);
    }
  }

  private eventToEntries(event: Record<string, unknown>): UiEntry[] {
    const type = event.type;
    if (type === "assistant") {
      const text = typeof event.text === "string" ? event.text : "";
      const calls = Array.isArray(event.toolCalls)
        ? (event.toolCalls as Array<{ name?: unknown }>)
            .map((c) => (typeof c?.name === "string" ? c.name : ""))
            .filter(Boolean)
        : [];
      if (!text && calls.length === 0) return [];
      return [{ role: "assistant", text, ...(calls.length ? { toolCalls: calls } : {}) }];
    }
    if (type === "tool_result") {
      const results = Array.isArray(event.results)
        ? (event.results as Array<{ isError?: boolean; content?: string }>)
        : [];
      return results.map((r) => ({
        role: "tool" as const,
        text: truncate(`${r.isError ? "Tool error: " : "Tool result: "}${r.content ?? ""}`, 3000),
      }));
    }
    if (type === "result") {
      if (event.isError === true) {
        return [
          {
            role: "error",
            text: `Claude reported an error: ${truncate(String(event.result ?? event.subtype ?? "unknown error"), 2000)}`,
          },
        ];
      }
      return [];
    }
    if (type === "error") {
      return [
        { role: "error", text: truncate(String(event.message ?? "Claude process error"), 2000) },
      ];
    }
    return [];
  }

  private appendEntries(entries: UiEntry[]): void {
    if (entries.length === 0) return;
    this.transcript.push(...entries);
    if (this.transcript.length > MAX_TRANSCRIPT) {
      this.transcript = this.transcript.slice(-MAX_TRANSCRIPT);
    }
  }

  private handleAgentEvent(type: string, data: unknown): void {
    switch (type) {
      case "snapshot": {
        this.applySnapshot(data as AgentSnapshot);
        this.error = null;
        this.postState();
        if (this.snapshot?.connected) void this.refreshSessions();
        else this.postState();
        return;
      }
      case "connection": {
        void this.refreshSnapshot().then(() => {
          if (this.snapshot?.connected) return this.refreshSessions();
        });
        return;
      }
      case "session": {
        const msg = data as { type?: string; payload?: Record<string, unknown> };
        if (msg.type === "session.status" && msg.payload) {
          const session = msg.payload.session as SessionLike | undefined;
          if (session && isUuid(session.id)) {
            const idx = this.sessions.findIndex((s) => s.id === session.id);
            if (idx >= 0) this.sessions[idx] = session;
            else this.sessions.unshift(session);
            if (session.state === "failed" && session.lastError) {
              this.error = `Session failed: ${session.lastError}`;
            }
            this.postState();
          }
        } else if (msg.type === "session.event" && msg.payload) {
          const sessionId = msg.payload.sessionId;
          const event = msg.payload.event as Record<string, unknown> | undefined;
          if (sessionId === this.activeSessionId && event) {
            this.appendEntries(this.eventToEntries(event));
            this.postState();
          }
        }
        return;
      }
      case "approval":
      case "proposal":
      case "workspace":
      case "pair":
      case "login":
      case "logout":
      case "revoked": {
        void this.refreshSnapshot();
        return;
      }
      default:
        return;
    }
  }

  async loadHistory(sessionId: string, post = true): Promise<void> {
    this.activeSessionId = sessionId;
    try {
      const result = await this.client.request<{
        events: Array<{ type: string; text?: string; event?: Record<string, unknown> }>;
      }>("session.history", { sessionId, limit: 300 });
      const entries: UiEntry[] = [];
      for (const item of result.events ?? []) {
        if (item.type === "user_prompt" && typeof item.text === "string") {
          entries.push({ role: "user", text: item.text });
        } else if (item.type === "event" && item.event) {
          entries.push(...this.eventToEntries(item.event));
        }
      }
      this.transcript = entries.slice(-MAX_TRANSCRIPT);
      this.error = null;
    } catch (err) {
      this.transcript = [];
      this.error = errorMessage(err);
    }
    if (post) this.postState();
  }

  private showView(): void {
    void vscode.commands.executeCommand("centralClaude.chatView.focus");
  }

  private async runAction(fn: () => Promise<void>, showPopup = false): Promise<void> {
    try {
      this.error = null;
      await fn();
    } catch (err) {
      const message = errorMessage(err);
      this.error = message;
      this.postState();
      if (showPopup) void vscode.window.showErrorMessage(`Central Claude: ${message}`);
    }
  }

  // ----- commands ----------------------------------------------------------

  async connect(): Promise<void> {
    await this.runAction(async () => {
      await this.client.connect();
      await this.refreshSnapshot();
      this.notice = "Connecting to VPS…";
      this.postState();
    }, true);
  }

  async disconnect(): Promise<void> {
    await this.runAction(async () => {
      await this.client.disconnect();
      await this.refreshSnapshot();
      this.notice = "Disconnected.";
      this.postState();
    }, true);
  }

  async pairDevice(): Promise<void> {
    const vpsUrl = await vscode.window.showInputBox({
      title: "Central Claude: Pair Device (1/3)",
      prompt: "VPS URL (https://...)",
      value: this.snapshot?.vpsUrl ?? "https://",
      ignoreFocusOut: true,
      validateInput: (v) => {
        try {
          const u = new URL(v.trim());
          if (
            u.protocol !== "https:" &&
            !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))
          ) {
            return "Use https:// (http:// only for localhost development)";
          }
          return null;
        } catch {
          return "Enter a valid URL";
        }
      },
    });
    if (!vpsUrl) return;
    const code = await vscode.window.showInputBox({
      title: "Central Claude: Pair Device (2/3)",
      prompt: "Single-use pairing code created on the VPS",
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim().length < 4 ? "Enter the pairing code" : null),
    });
    if (!code) return;
    const name = await vscode.window.showInputBox({
      title: "Central Claude: Pair Device (3/3)",
      prompt: "Display name for this computer (optional)",
      ignoreFocusOut: true,
    });
    await this.runAction(async () => {
      await this.client.pair(vpsUrl.trim(), code.trim(), name?.trim() || undefined);
      this.notice = "Device paired.";
      await this.refreshSnapshot();
    }, true);
  }

  /** Signs the local agent in with a server account (username + password). */
  async loginAccount(
    vpsUrl: string,
    username: string,
    password: string,
    displayName?: string,
  ): Promise<void> {
    await this.runAction(async () => {
      await this.client.login(vpsUrl, username, password, displayName);
      await this.refreshSnapshot();
      const account = this.snapshot?.account;
      this.notice = account
        ? `Signed in as ${account.displayName} (@${account.username}).`
        : "Signed in.";
      this.postState();
    }, true);
  }

  /** Signs out locally: removes the stored device credential and clears identity. */
  async logoutAccount(): Promise<void> {
    await this.runAction(async () => {
      await this.client.logout();
      this.sessions = [];
      this.activeSessionId = null;
      this.transcript = [];
      this.selectedWorkspaceId = null;
      await this.refreshSnapshot();
      this.notice = "Signed out. You can sign in again with your username and password.";
      this.postState();
    }, true);
  }

  /** Command-palette sign-in prompt. */
  async loginCommand(): Promise<void> {
    const vpsUrl = await vscode.window.showInputBox({
      title: "Central Claude: Sign In (1/4)",
      prompt:
        "Server URL (https://...; http://<ip>:<port> only if the local agent allows insecure HTTP)",
      value: this.snapshot?.vpsUrl ?? "https://",
      ignoreFocusOut: true,
      validateInput: (v) => {
        try {
          const u = new URL(v.trim());
          if (u.protocol !== "https:" && u.protocol !== "http:") return "Use an http(s) URL";
          return null;
        } catch {
          return "Enter a valid URL";
        }
      },
    });
    if (!vpsUrl) return;
    const username = await vscode.window.showInputBox({
      title: "Central Claude: Sign In (2/4)",
      prompt: "Username",
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim().length < 1 ? "Enter your username" : null),
    });
    if (!username) return;
    const password = await vscode.window.showInputBox({
      title: "Central Claude: Sign In (3/4)",
      prompt: "Password",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.length < 1 ? "Enter your password" : null),
    });
    if (!password) return;
    const name = await vscode.window.showInputBox({
      title: "Central Claude: Sign In (4/4)",
      prompt: "Display name for this computer (optional)",
      ignoreFocusOut: true,
    });
    await this.loginAccount(vpsUrl.trim(), username.trim(), password, name?.trim() || undefined);
  }

  async registerWorkspace(folderPath?: string): Promise<void> {
    await this.runAction(async () => {
      let folder = folderPath;
      if (!folder) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Register Workspace",
          title: "Select a local folder to make available to Claude",
        });
        if (!picked || picked.length === 0) return;
        folder = picked[0]!.fsPath;
      }
      const ws = await this.client.registerWorkspace(folder, path.basename(folder));
      const id = ws.workspaceId;
      if (isUuid(id)) this.selectedWorkspaceId = id;
      this.notice = `Workspace registered: ${String(ws.displayName ?? path.basename(folder))}`;
      await this.refreshSnapshot();
    }, true);
  }

  async unregisterWorkspace(workspaceId?: string, skipConfirm = false): Promise<void> {
    await this.runAction(async () => {
      let id = workspaceId;
      if (!id) {
        const workspaces = (this.snapshot?.workspaces ?? []) as Array<{
          workspaceId: string;
          displayName: string;
          canonicalLocalPath: string;
        }>;
        const pick = await vscode.window.showQuickPick(
          workspaces.map((w) => ({
            label: w.displayName,
            description: w.canonicalLocalPath,
            id: w.workspaceId,
          })),
          { title: "Unregister Workspace" },
        );
        if (!pick) return;
        id = pick.id;
      }
      if (!isUuid(id)) throw new Error("Invalid workspace id");
      if (!skipConfirm) {
        const confirm = await vscode.window.showWarningMessage(
          "Remove this workspace registration? Claude will no longer be able to access this folder.",
          { modal: true },
          "Unregister",
        );
        if (confirm !== "Unregister") return;
      }
      await this.client.unregisterWorkspace(id);
      if (this.selectedWorkspaceId === id) this.selectedWorkspaceId = null;
      this.notice = "Workspace unregistered.";
      await this.refreshSnapshot();
    }, true);
  }

  async newSession(workspaceId?: string): Promise<void> {
    await this.runAction(async () => {
      if (!this.snapshot?.connected) throw new Error("Not connected to the VPS. Connect first.");
      let id = workspaceId ?? this.selectedWorkspaceId ?? undefined;
      const workspaces = (
        (this.snapshot.workspaces ?? []) as Array<{
          workspaceId: string;
          displayName: string;
          enabled: boolean;
        }>
      ).filter((w) => w.enabled);
      if (workspaces.length === 0) {
        throw new Error("No workspace registered. Register a local workspace first.");
      }
      if (!id || !workspaces.some((w) => w.workspaceId === id)) {
        if (workspaces.length === 1) {
          id = workspaces[0]!.workspaceId;
        } else {
          const pick = await vscode.window.showQuickPick(
            workspaces.map((w) => ({ label: w.displayName, id: w.workspaceId })),
            { title: "Select a workspace for the new session" },
          );
          if (!pick) return;
          id = pick.id;
        }
      }
      const session = await this.client.request<SessionLike>(
        "session.create",
        { workspaceId: id },
        45_000,
      );
      this.selectedWorkspaceId = id;
      if (this.error?.startsWith("Session failed")) this.error = null;
      await this.refreshSessions();
      await this.loadHistory(session.id);
      this.activeSessionId = session.id;
      this.notice = `Session started for ${workspaces.find((w) => w.workspaceId === id)?.displayName ?? "workspace"}.`;
      this.postState();
      this.showView();
    }, true);
  }

  async resumeSession(sessionId?: string): Promise<void> {
    await this.runAction(async () => {
      if (!this.snapshot?.connected) throw new Error("Not connected to the VPS. Connect first.");
      let id = sessionId;
      if (!id) {
        await this.refreshSessions();
        if (this.sessions.length === 0)
          throw new Error("No sessions yet. Create a new session first.");
        const pick = await vscode.window.showQuickPick(
          this.sessions.map((s) => ({
            label: s.title,
            description: `${s.state} · ${s.id.slice(0, 8)}`,
            id: s.id,
          })),
          { title: "Resume Session" },
        );
        if (!pick) return;
        id = pick.id;
      }
      if (!isUuid(id)) throw new Error("Invalid session id");
      await this.client.request<SessionLike>("session.resume", { sessionId: id }, 45_000);
      await this.refreshSessions();
      await this.loadHistory(id);
      this.notice = "Session resumed.";
      this.postState();
      this.showView();
    }, true);
  }

  async stopSession(sessionId?: string): Promise<void> {
    await this.runAction(async () => {
      if (!this.snapshot?.connected) throw new Error("Not connected to the VPS.");
      let id = sessionId ?? this.activeSessionId ?? undefined;
      if (!id) {
        const pick = await vscode.window.showQuickPick(
          this.sessions.map((s) => ({ label: s.title, description: s.state, id: s.id })),
          { title: "Stop Session" },
        );
        if (!pick) return;
        id = pick.id;
      }
      if (!isUuid(id)) throw new Error("Invalid session id");
      await this.client.request<SessionLike>("session.stop", { sessionId: id });
      await this.refreshSessions();
      this.notice = "Session stopped.";
      this.postState();
    }, true);
  }

  async showSessionLogs(sessionId?: string): Promise<void> {
    await this.runAction(async () => {
      if (!this.snapshot?.connected) throw new Error("Not connected to the VPS.");
      let id = sessionId ?? this.activeSessionId ?? undefined;
      if (!id) {
        const pick = await vscode.window.showQuickPick(
          this.sessions.map((s) => ({ label: s.title, description: s.state, id: s.id })),
          { title: "Show Session Logs" },
        );
        if (!pick) return;
        id = pick.id;
      }
      if (!isUuid(id)) throw new Error("Invalid session id");
      const logs = await this.client.request<{ content: string; truncated: boolean }>(
        "session.logs",
        {
          sessionId: id,
          maxBytes: 256 * 1024,
        },
      );
      const doc = await vscode.workspace.openTextDocument({
        language: "json",
        content: `${logs.truncated ? "// Showing the tail of the session log (older content omitted)\n" : ""}${logs.content || "// Session log is empty"}`,
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }, true);
  }

  async revokeDevice(): Promise<void> {
    await this.runAction(async () => {
      const vpsUrl =
        this.snapshot?.vpsUrl ??
        (await vscode.window.showInputBox({
          title: "Revoke Device",
          prompt: "VPS URL",
          value: "https://",
          ignoreFocusOut: true,
        }));
      if (!vpsUrl) return;
      const ownerToken = await vscode.window.showInputBox({
        title: "Revoke Device (admin only)",
        prompt: "Owner admin token (not stored)",
        password: true,
        ignoreFocusOut: true,
      });
      if (!ownerToken) return;
      const list = await adminRequest(vpsUrl, "GET", "/api/admin/devices", ownerToken);
      if (list.status !== 200) throw new Error(`Admin API error (HTTP ${list.status})`);
      const devices = (list.body.devices ?? []) as Array<{
        id: string;
        displayName: string;
        platform: string;
        revokedAt: string | null;
      }>;
      const active = devices.filter((d) => !d.revokedAt);
      if (active.length === 0) {
        void vscode.window.showInformationMessage("No active devices to revoke.");
        return;
      }
      const pick = await vscode.window.showQuickPick(
        active.map((d) => ({
          label: d.displayName,
          description: `${d.platform} · ${d.id}`,
          id: d.id,
        })),
        { title: "Select device to revoke" },
      );
      if (!pick) return;
      const confirm = await vscode.window.showWarningMessage(
        `Revoke device "${pick.label}"? Its sessions will be stopped immediately and it must be paired again.`,
        { modal: true },
        "Revoke",
      );
      if (confirm !== "Revoke") return;
      const result = await adminRequest(
        vpsUrl,
        "POST",
        `/api/admin/devices/${encodeURIComponent(pick.id)}/revoke`,
        ownerToken,
        {},
      );
      if (result.status !== 200) throw new Error(`Revoke failed (HTTP ${result.status})`);
      this.notice = `Device revoked: ${pick.label}`;
      void vscode.window.showInformationMessage(`Device revoked: ${pick.label}`);
      await this.refreshAll(false);
    }, true);
  }

  // ----- webview message handling ------------------------------------------

  async handleWebviewMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    const type = msg.type;
    if (typeof type !== "string") return;
    switch (type) {
      case "ready": {
        this.postState();
        await this.refreshAll(true);
        return;
      }
      case "refresh": {
        await this.refreshAll(false);
        return;
      }
      case "connect": {
        await this.connect();
        return;
      }
      case "disconnect": {
        await this.disconnect();
        return;
      }
      case "pairDevice": {
        await this.pairDevice();
        return;
      }
      case "login": {
        const vpsUrl = typeof msg.vpsUrl === "string" ? msg.vpsUrl.trim() : "";
        const username = typeof msg.username === "string" ? msg.username.trim() : "";
        const password = typeof msg.password === "string" ? msg.password : "";
        const displayName = typeof msg.displayName === "string" ? msg.displayName.trim() : "";
        if (!vpsUrl || vpsUrl.length > 2000) {
          this.setError("Enter the server URL (for example https://claude.example.com).");
          return;
        }
        try {
          const u = new URL(vpsUrl);
          if (u.protocol !== "https:" && u.protocol !== "http:") {
            this.setError(
              "Server URL must start with https:// (or http:// for a direct-IP dev setup).",
            );
            return;
          }
        } catch {
          this.setError("Enter a valid server URL.");
          return;
        }
        if (!username || username.length > 64) {
          this.setError("Enter your username.");
          return;
        }
        if (!password || password.length > 200) {
          this.setError("Enter your password.");
          return;
        }
        if (displayName.length > 80) {
          this.setError("Device name must be 80 characters or fewer.");
          return;
        }
        await this.loginAccount(vpsUrl, username, password, displayName || undefined);
        return;
      }
      case "logout": {
        await this.logoutAccount();
        return;
      }
      case "registerWorkspace": {
        await this.registerWorkspace();
        return;
      }
      case "unregisterWorkspace": {
        if (!isUuid(msg.workspaceId)) return;
        await this.unregisterWorkspace(msg.workspaceId);
        return;
      }
      case "selectWorkspace": {
        if (!isUuid(msg.workspaceId)) return;
        const exists = ((this.snapshot?.workspaces ?? []) as Array<{ workspaceId: string }>).some(
          (w) => w.workspaceId === msg.workspaceId,
        );
        if (!exists) return;
        this.selectedWorkspaceId = msg.workspaceId;
        this.postState();
        return;
      }
      case "newSession": {
        await this.newSession();
        return;
      }
      case "selectSession": {
        if (!isUuid(msg.sessionId)) return;
        if (!this.sessions.some((s) => s.id === msg.sessionId)) {
          this.setError("Session not found. Refresh and try again.");
          return;
        }
        await this.loadHistory(msg.sessionId);
        return;
      }
      case "resumeSession": {
        if (!isUuid(msg.sessionId)) return;
        await this.resumeSession(msg.sessionId);
        return;
      }
      case "stopSession": {
        if (msg.sessionId !== undefined && !isUuid(msg.sessionId)) return;
        await this.stopSession(msg.sessionId as string | undefined);
        return;
      }
      case "sendPrompt": {
        await this.runAction(async () => {
          if (typeof msg.text !== "string" || msg.text.trim().length === 0) return;
          if (msg.text.length > 100_000) throw new Error("Prompt is too long");
          if (!this.activeSessionId) throw new Error("Select or create a session first.");
          if (!this.snapshot?.connected) throw new Error("Not connected to the VPS.");
          if (this.busy) throw new Error("A prompt is already being sent.");
          this.busy = true;
          this.postState();
          try {
            await this.client.request(
              "session.prompt",
              { sessionId: this.activeSessionId, text: msg.text },
              30_000,
            );
            this.appendEntries([{ role: "user", text: msg.text }]);
          } finally {
            this.busy = false;
          }
          this.postState();
        });
        return;
      }
      case "decideApproval": {
        if (!isUuid(msg.approvalId)) return;
        if (msg.decision !== "approve" && msg.decision !== "deny") return;
        await this.runAction(async () => {
          await this.client.decideApproval(
            msg.approvalId as string,
            msg.decision as "approve" | "deny",
          );
          this.notice = msg.decision === "approve" ? "Approved." : "Denied.";
          await this.refreshSnapshot();
        });
        return;
      }
      case "dismissMessage": {
        this.error = null;
        this.notice = null;
        this.postState();
        return;
      }
      default:
        return;
    }
  }
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "centralClaude.chatView";
  private view: vscode.WebviewView | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly controller: CentralClaudeController,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      enableCommandUris: false,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    webviewView.webview.html = this.html(webviewView.webview);
    const sub = webviewView.webview.onDidReceiveMessage((msg) => {
      void this.controller.handleWebviewMessage(msg);
    });
    webviewView.onDidDispose(() => {
      sub.dispose();
      this.view = null;
      this.controller.attachView(null);
    });
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.controller.postState();
        void this.controller.refreshAll(false);
      }
    });
    this.controller.attachView(this);
  }

  postState(state: UiState): void {
    this.view?.webview.postMessage({ type: "state", state });
  }

  private html(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "main.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "style.css"),
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri.toString()}">
  <title>Central Claude</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new CentralClaudeController(context);
  const provider = new ChatViewProvider(context, controller);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  for (const d of controller.start()) context.subscriptions.push(d);
  const reg = (id: string, fn: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg("centralClaude.connect", () => controller.connect());
  reg("centralClaude.disconnect", () => controller.disconnect());
  reg("centralClaude.login", () => controller.loginCommand());
  reg("centralClaude.logout", () => controller.logoutAccount());
  reg("centralClaude.pairDevice", () => controller.pairDevice());
  reg("centralClaude.registerWorkspace", () => controller.registerWorkspace());
  reg("centralClaude.unregisterWorkspace", () => controller.unregisterWorkspace());
  reg("centralClaude.newSession", () => controller.newSession());
  reg("centralClaude.resumeSession", () => controller.resumeSession());
  reg("centralClaude.stopSession", () => controller.stopSession());
  reg("centralClaude.showSessionLogs", () => controller.showSessionLogs());
  reg("centralClaude.revokeDevice", () => controller.revokeDevice());
  reg("centralClaude.refresh", () => controller.refreshAll(false));
}

export function deactivate(): void {
  // Subscriptions are disposed by VS Code.
}
