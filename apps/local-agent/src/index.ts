export {
  LocalAgent,
  type AgentSnapshot,
  type AgentEvent,
  type LocalAgentOptions,
} from "./agent.js";
export {
  loadAgentConfig,
  normalizeServerUrl,
  websocketUrlFor,
  AGENT_VERSION,
  type AgentConfig,
  type AgentConfigOverrides,
  type AgentLimits,
} from "./config.js";
export {
  AgentConnection,
  type ConnectionStatus,
  type ConnectionState,
  type ControlRequestType,
} from "./connection.js";
export { AgentError, toOperationError } from "./errors.js";
export {
  FileCredentialStore,
  MacKeychainCredentialStore,
  WindowsDpapiCredentialStore,
  createCredentialStore,
  type CredentialStore,
} from "./credentials.js";
export { WorkspaceRegistry, type AgentWorkspace } from "./workspace.js";
export {
  buildFsPolicy,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveWorkspaceRoot,
  searchWorkspaceFiles,
  type FsPolicy,
} from "./filesystem.js";
export { gitDiff, gitStatus, runGit } from "./git.js";
export { ProposalStore, type PatchPolicy } from "./patch.js";
export { ApprovalManager, type ApprovalOutcome } from "./approvals.js";
export { AgentOperations } from "./operations.js";
export {
  buildTaskEnv,
  resolveTask,
  runTaskCommand,
  killTaskTree,
  type TaskRunResult,
} from "./task-runner.js";
export { LocalIpcServer } from "./ipc.js";
