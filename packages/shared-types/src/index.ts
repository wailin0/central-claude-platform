/**
 * Core domain types shared across server, agents, MCP bridge, and extension.
 * All timestamps are UTC ISO-8601 strings. Externally visible IDs are UUIDv4.
 */

export type Platform = "macos" | "windows";

export type AccountRole = "admin" | "user";

/** Public account fields safe to send to clients (never includes the password hash). */
export type AccountPublic = {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
};

export type Device = {
  id: string;
  displayName: string;
  platform: Platform;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** SHA-256 hex hash of the device credential. Never the raw credential. */
  credentialHash: string;
  agentVersion?: string | null;
  /** Account that owns this device (null for legacy owner-paired devices). */
  userId?: string | null;
};

export type Workspace = {
  id: string;
  deviceId: string;
  displayName: string;
  /** Opaque local path recorded for display. The VPS never opens this path. */
  canonicalLocalPath: string;
  createdAt: string;
  lastSeenAt: string | null;
  enabled: boolean;
};

export type SessionState =
  "creating" | "waiting_for_agent" | "running" | "idle" | "stopping" | "stopped" | "failed";

export type Session = {
  id: string;
  deviceId: string;
  workspaceId: string;
  title: string;
  state: SessionState;
  createdAt: string;
  updatedAt: string;
  processId: number | null;
  logPath: string;
  lastError: string | null;
};

export type AuditActorType = "owner" | "account" | "device" | "system";
export type AuditOutcome = "allowed" | "denied" | "failed";

export type AuditEvent = {
  id: string;
  timestamp: string;
  actorType: AuditActorType;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: AuditOutcome;
  details: Record<string, unknown>;
};

export type SessionContext = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  allowedTools: Set<string>;
};

/** Called by the session server to describe the session-scoped MCP toolset. */
export const DEFAULT_MCP_TOOLS = [
  "workspace_info",
  "workspace_list_files",
  "file_read",
  "file_search",
  "git_status",
  "git_diff",
  "file_propose_patch",
  "file_apply_patch",
  "task_run_approved",
] as const;

export type McpToolName = (typeof DEFAULT_MCP_TOOLS)[number];

export const MCP_SERVER_NAME = "local-workspace";

export function mcpQualifiedToolName(tool: McpToolName): string {
  return `mcp__${MCP_SERVER_NAME}__${tool}`;
}

/** Structured patch edit: replace exact text in the base file. */
export type PatchEdit = {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
};

export type PatchProposalState = "pending" | "applied" | "rejected" | "expired";

export type PatchProposal = {
  proposalId: string;
  workspaceId: string;
  path: string;
  expectedHash: string;
  baseHash: string;
  newHash: string;
  diff: string;
  summary: string;
  state: PatchProposalState;
  createdAt: string;
  expiresAt: string;
  appliedAt: string | null;
};

export type TaskDefinition = {
  id: string;
  label: string;
  command: string;
  args: string[];
  allowExtraArgs?: boolean;
  mayModifyFiles: boolean;
  timeoutMs: number;
  expectedSideEffects: string;
};

export const DEFAULT_TASKS: TaskDefinition[] = [
  {
    id: "git-status",
    label: "git status",
    command: "git",
    args: ["status"],
    mayModifyFiles: false,
    timeoutMs: 15_000,
    expectedSideEffects: "Read-only repository status output.",
  },
  {
    id: "git-diff",
    label: "git diff",
    command: "git",
    args: ["diff", "--no-color"],
    mayModifyFiles: false,
    timeoutMs: 15_000,
    expectedSideEffects: "Read-only diff output.",
  },
  {
    id: "npm-test",
    label: "npm test",
    command: "npm",
    args: ["test"],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Runs the project's test script; tests may write build/cache artifacts.",
  },
  {
    id: "npm-run-build",
    label: "npm run build",
    command: "npm",
    args: ["run", "build"],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Runs the project's build script; writes build artifacts.",
  },
  {
    id: "pnpm-test",
    label: "pnpm test",
    command: "pnpm",
    args: ["test"],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Runs the project's test script; tests may write build/cache artifacts.",
  },
  {
    id: "pnpm-build",
    label: "pnpm build",
    command: "pnpm",
    args: ["build"],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Runs the project's build script; writes build artifacts.",
  },
  {
    id: "dotnet-test",
    label: "dotnet test",
    command: "dotnet",
    args: ["test"],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Builds and runs .NET tests; writes bin/obj artifacts.",
  },
  {
    id: "pytest",
    label: "pytest",
    command: "pytest",
    args: [],
    mayModifyFiles: true,
    timeoutMs: 300_000,
    expectedSideEffects: "Runs Python tests; may write cache and coverage artifacts.",
  },
];

export type ApprovalKind = "patch" | "task";

export type ApprovalRequest = {
  approvalId: string;
  kind: ApprovalKind;
  workspaceId: string;
  workspaceName: string;
  createdAt: string;
  expiresAt: string;
  summary: string;
  /** Present for patch approvals. */
  patch?: {
    proposalId: string;
    path: string;
    diff: string;
    baseHash: string;
    newHash: string;
  };
  /** Present for task approvals. */
  task?: {
    taskId: string;
    label: string;
    command: string;
    args: string[];
    cwdLabel: string;
    mayModifyFiles: boolean;
    timeoutMs: number;
    expectedSideEffects: string;
  };
};

export type ApprovalRecord = ApprovalRequest & {
  state: "pending" | "approved" | "denied" | "expired" | "cancelled";
  decidedAt: string | null;
  decisionReason: string | null;
};

/** Normalised agent operation result envelope. */
export type OperationError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};
