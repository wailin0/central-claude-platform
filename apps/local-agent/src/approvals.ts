import crypto from "node:crypto";
import type { ApprovalRecord, ApprovalRequest } from "@ccp/shared-types";
import { AgentError } from "./errors.js";
import { throwIfAborted } from "./filesystem.js";

export type ApprovalOutcome = {
  outcome: "approved" | "denied" | "expired" | "cancelled";
  reason: string | null;
};

type Pending = {
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
};

const MAX_HISTORY = 200;

/** Holds pending local user approvals. Decisions can only come from the local IPC API. */
export class ApprovalManager {
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* ignore */
      }
    }
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private pruneHistory(): void {
    if (this.records.size <= MAX_HISTORY) return;
    const finished = [...this.records.values()]
      .filter((r) => r.state !== "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (this.records.size > MAX_HISTORY && finished.length > 0) {
      const oldest = finished.shift()!;
      this.records.delete(oldest.approvalId);
    }
  }

  create(
    input: Omit<ApprovalRequest, "approvalId" | "createdAt" | "expiresAt">,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    if (signal?.aborted) {
      return Promise.reject(new AgentError("CANCELLED", "Operation was cancelled"));
    }
    const approvalId = crypto.randomUUID();
    const nowMs = this.clock().getTime();
    const record: ApprovalRecord = {
      ...input,
      approvalId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + timeoutMs).toISOString(),
      state: "pending",
      decidedAt: null,
      decisionReason: null,
    };
    this.records.set(approvalId, record);
    this.pruneHistory();

    return new Promise<ApprovalOutcome>((resolve) => {
      const settle = (outcome: ApprovalOutcome["outcome"], reason: string | null) => {
        const current = this.records.get(approvalId);
        if (!current || current.state !== "pending") return;
        current.state =
          outcome === "denied"
            ? "denied"
            : outcome === "expired"
              ? "expired"
              : outcome === "cancelled"
                ? "cancelled"
                : "approved";
        current.decidedAt = this.now();
        current.decisionReason = reason;
        const p = this.pending.get(approvalId);
        if (p) {
          clearTimeout(p.timer);
          p.cleanup();
          this.pending.delete(approvalId);
        }
        this.notify();
        resolve({ outcome, reason });
      };

      const timer = setTimeout(() => {
        settle("expired", "Approval request timed out");
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => settle("cancelled", "Operation was cancelled");
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener("abort", onAbort);

      this.pending.set(approvalId, {
        resolve: (outcome) => resolve(outcome),
        timer,
        cleanup,
      });
      this.notify();
    });
  }

  decide(approvalId: string, decision: "approve" | "deny", reason?: string): ApprovalRecord {
    const record = this.records.get(approvalId);
    if (!record) throw new AgentError("APPROVAL_NOT_FOUND", "Approval request not found");
    if (record.state !== "pending" || !this.pending.has(approvalId)) {
      throw new AgentError(
        "APPROVAL_ALREADY_DECIDED",
        `Approval request is already ${record.state}`,
      );
    }
    const outcome: ApprovalOutcome = {
      outcome: decision === "approve" ? "approved" : "denied",
      reason: reason?.slice(0, 500) ?? null,
    };
    record.state = decision === "approve" ? "approved" : "denied";
    record.decidedAt = this.now();
    record.decisionReason = outcome.reason;
    const p = this.pending.get(approvalId)!;
    clearTimeout(p.timer);
    p.cleanup();
    this.pending.delete(approvalId);
    this.notify();
    p.resolve(outcome);
    return record;
  }

  private settleInternal(approvalId: string, state: "cancelled" | "expired", reason: string): void {
    const record = this.records.get(approvalId);
    const p = this.pending.get(approvalId);
    if (!record || record.state !== "pending" || !p) return;
    record.state = state;
    record.decidedAt = this.now();
    record.decisionReason = reason;
    clearTimeout(p.timer);
    p.cleanup();
    this.pending.delete(approvalId);
    this.notify();
    p.resolve({ outcome: state, reason });
  }

  cancel(approvalId: string, reason: string): void {
    this.settleInternal(approvalId, "cancelled", reason);
  }

  cancelAll(reason: string): void {
    for (const id of [...this.pending.keys()]) {
      this.settleInternal(id, "cancelled", reason);
    }
  }

  cancelForWorkspace(workspaceId: string, reason: string): void {
    for (const [id, p] of this.pending) {
      const record = this.records.get(id);
      if (record?.workspaceId === workspaceId) {
        clearTimeout(p.timer);
        this.settleInternal(id, "cancelled", reason);
      }
    }
  }

  get(approvalId: string): ApprovalRecord | undefined {
    return this.records.get(approvalId);
  }

  list(): ApprovalRecord[] {
    return [...this.records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

export { throwIfAborted };
