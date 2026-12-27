import type { Operation } from "@ccp/protocol";
import type { Logger } from "@ccp/logging";
import type { AgentLimits } from "./config.js";
import type { ApprovalManager } from "./approvals.js";
import { AgentError } from "./errors.js";
import type { FsPolicy } from "./filesystem.js";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveWorkspaceRoot,
  searchWorkspaceFiles,
  throwIfAborted,
} from "./filesystem.js";
import { gitDiff, gitStatus } from "./git.js";
import type { ProposalStore } from "./patch.js";
import { resolveTask, runTaskCommand } from "./task-runner.js";
import type { AgentWorkspace, WorkspaceRegistry } from "./workspace.js";

export type AgentOperationsOptions = {
  registry: WorkspaceRegistry;
  policy: FsPolicy;
  limits: AgentLimits;
  proposals: ProposalStore;
  approvals: ApprovalManager;
  logger: Logger;
  onProposalsChanged?: () => void;
  onWorkspaceActivity?: () => void;
};

export class AgentOperations {
  private readonly registry: WorkspaceRegistry;
  private readonly policy: FsPolicy;
  private readonly limits: AgentLimits;
  private readonly proposals: ProposalStore;
  private readonly approvals: ApprovalManager;
  private readonly logger: Logger;
  private readonly onProposalsChanged?: () => void;
  private readonly onWorkspaceActivity?: () => void;

  constructor(opts: AgentOperationsOptions) {
    this.registry = opts.registry;
    this.policy = opts.policy;
    this.limits = opts.limits;
    this.proposals = opts.proposals;
    this.approvals = opts.approvals;
    this.logger = opts.logger;
    this.onProposalsChanged = opts.onProposalsChanged;
    this.onWorkspaceActivity = opts.onWorkspaceActivity;
  }

  private getWorkspace(workspaceId: string): AgentWorkspace {
    const ws = this.registry.get(workspaceId);
    if (!ws) {
      throw new AgentError("WORKSPACE_NOT_FOUND", "Workspace is not registered on this device");
    }
    return ws;
  }

  private touch(ws: AgentWorkspace): void {
    this.registry.touch(ws.id);
    this.onWorkspaceActivity?.();
  }

  async execute(operation: Operation, signal?: AbortSignal): Promise<unknown> {
    throwIfAborted(signal);
    switch (operation.op) {
      case "workspace.list": {
        return this.registry.list().map((w) => ({
          workspaceId: w.id,
          displayName: w.displayName,
          enabled: w.enabled,
          lastSeenAt: w.lastSeenAt,
        }));
      }
      case "workspace.info": {
        const ws = this.getWorkspace(operation.workspaceId);
        return this.registry.publicInfo(ws);
      }
      case "workspace.listFiles": {
        const ws = this.getWorkspace(operation.workspaceId);
        const result = await listWorkspaceFiles(
          ws,
          { path: operation.path, maxDepth: operation.maxDepth, maxResults: operation.maxResults },
          this.policy,
          signal,
        );
        this.touch(ws);
        return result;
      }
      case "file.read": {
        const ws = this.getWorkspace(operation.workspaceId);
        const result = await readWorkspaceFile(ws, operation.path, this.policy, signal);
        this.touch(ws);
        return result;
      }
      case "file.search": {
        const ws = this.getWorkspace(operation.workspaceId);
        const result = await searchWorkspaceFiles(
          ws,
          {
            query: operation.query,
            regex: operation.regex,
            include: operation.include,
            exclude: operation.exclude,
            maxResults: operation.maxResults,
          },
          this.policy,
          signal,
        );
        this.touch(ws);
        return result;
      }
      case "git.status": {
        const ws = this.getWorkspace(operation.workspaceId);
        const result = await gitStatus(ws, this.policy, signal);
        this.touch(ws);
        return result;
      }
      case "git.diff": {
        const ws = this.getWorkspace(operation.workspaceId);
        const result = await gitDiff(
          ws,
          { path: operation.path, staged: operation.staged },
          this.policy,
          signal,
        );
        this.touch(ws);
        return result;
      }
      case "file.proposePatch": {
        const ws = this.getWorkspace(operation.workspaceId);
        const root = await resolveWorkspaceRoot(ws);
        const proposal = await this.proposals.propose(ws, root, {
          path: operation.path,
          expectedHash: operation.expectedHash,
          edits: operation.edits,
        });
        this.onProposalsChanged?.();
        this.logger.info("patch.proposed", {
          workspaceId: ws.id,
          proposalId: proposal.proposalId,
          path: proposal.path,
        });
        return proposal;
      }
      case "file.applyPatch": {
        const ws = this.getWorkspace(operation.workspaceId);
        const root = await resolveWorkspaceRoot(ws);
        const { proposal, currentHash } = await this.proposals.prepareApply(
          operation.proposalId,
          ws.id,
          root,
        );
        throwIfAborted(signal);
        const decision = await this.approvals.create(
          {
            kind: "patch",
            workspaceId: ws.id,
            workspaceName: ws.displayName,
            summary: `Apply patch to ${proposal.path}`,
            patch: {
              proposalId: proposal.proposalId,
              path: proposal.path,
              diff: proposal.diff,
              baseHash: proposal.baseHash,
              newHash: proposal.newHash,
            },
          },
          this.limits.approvalTimeoutMs,
          signal,
        );
        if (decision.outcome === "cancelled") {
          throw new AgentError("CANCELLED", "Operation was cancelled");
        }
        if (decision.outcome === "expired") {
          throw new AgentError("APPROVAL_TIMEOUT", "The patch approval request timed out");
        }
        if (decision.outcome !== "approved") {
          throw new AgentError(
            "APPROVAL_DENIED",
            `The user denied the patch${decision.reason ? `: ${decision.reason}` : ""}`,
          );
        }
        const applied = await this.proposals.commit(proposal.proposalId, ws.id, root, currentHash);
        this.onProposalsChanged?.();
        this.touch(ws);
        this.logger.info("patch.applied", {
          workspaceId: ws.id,
          proposalId: applied.proposalId,
          path: applied.path,
        });
        return {
          applied: true,
          proposalId: applied.proposalId,
          path: applied.path,
          sha256: applied.newHash,
          newHash: applied.newHash,
          appliedAt: applied.appliedAt,
        };
      }
      case "task.run": {
        const ws = this.getWorkspace(operation.workspaceId);
        const root = await resolveWorkspaceRoot(ws);
        const resolved = resolveTask(ws.tasks, operation.taskId, operation.args);
        throwIfAborted(signal);
        const task = resolved.task;
        const decision = await this.approvals.create(
          {
            kind: "task",
            workspaceId: ws.id,
            workspaceName: ws.displayName,
            summary: `Run task: ${[resolved.command, ...resolved.args].join(" ")}`,
            task: {
              taskId: task.id,
              label: task.label,
              command: resolved.command,
              args: resolved.args,
              cwdLabel: ws.canonicalLocalPath,
              mayModifyFiles: task.mayModifyFiles,
              timeoutMs: task.timeoutMs,
              expectedSideEffects: task.expectedSideEffects,
            },
          },
          this.limits.approvalTimeoutMs,
          signal,
        );
        if (decision.outcome === "cancelled") {
          throw new AgentError("CANCELLED", "Operation was cancelled");
        }
        if (decision.outcome === "expired") {
          throw new AgentError("APPROVAL_TIMEOUT", "The task approval request timed out");
        }
        if (decision.outcome !== "approved") {
          throw new AgentError(
            "APPROVAL_DENIED",
            `The user denied the task${decision.reason ? `: ${decision.reason}` : ""}`,
          );
        }
        const result = await runTaskCommand({
          resolved,
          cwd: root,
          maxOutputBytes: this.limits.maxTaskOutputBytes,
          signal,
        });
        if (result.cancelled) {
          throw new AgentError("CANCELLED", "Task was cancelled");
        }
        this.logger.info("task.finished", {
          workspaceId: ws.id,
          taskId: result.taskId,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
        });
        this.touch(ws);
        return result;
      }
    }
  }
}
