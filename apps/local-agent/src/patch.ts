import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import type { PatchEdit, PatchProposal } from "@ccp/shared-types";
import { resolveWorkspacePath, type ExclusionMatcher } from "@ccp/validation";
import { AgentError } from "./errors.js";
import type { AgentWorkspace } from "./workspace.js";

function sha256Hex(buf: string | Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

type ProposalInternal = {
  proposal: PatchProposal;
  newContent: string;
  workspaceId: string;
};

export type PatchPolicy = {
  ttlMs: number;
  maxFileBytes: number;
  exclusions: ExclusionMatcher;
  clock?: () => Date;
};

export class ProposalStore {
  private readonly proposals = new Map<string, ProposalInternal>();

  constructor(private readonly policy: PatchPolicy) {}

  private now(): Date {
    return this.policy.clock?.() ?? new Date();
  }

  private refresh(entry: ProposalInternal): PatchProposal {
    const p = entry.proposal;
    if (p.state === "pending" && Date.parse(p.expiresAt) <= this.now().getTime()) {
      p.state = "expired";
    }
    return p;
  }

  private publicCopy(p: PatchProposal): PatchProposal {
    return { ...p };
  }

  async propose(
    workspace: AgentWorkspace,
    rootReal: string,
    input: { path: string; expectedHash: string; edits: PatchEdit[] },
  ): Promise<PatchProposal> {
    const resolved = await resolveWorkspacePath(rootReal, input.path, {
      exclusions: this.policy.exclusions,
      mustExist: true,
      regularFile: true,
    });
    const st = await fs.promises.stat(resolved.absolute);
    if (st.size > this.policy.maxFileBytes) {
      throw new AgentError("FILE_TOO_LARGE", "File exceeds the editable size limit");
    }
    const buf = await fs.promises.readFile(resolved.absolute);
    if (buf.subarray(0, Math.min(8000, buf.byteLength)).includes(0)) {
      throw new AgentError("BINARY_FILE", "Binary files cannot be patched as text");
    }
    const baseHash = sha256Hex(buf);
    if (baseHash !== input.expectedHash) {
      throw new AgentError(
        "PATCH_CONFLICT",
        "The file changed since it was read (expected hash mismatch). Re-read the file and propose the patch again.",
        { currentHash: baseHash },
      );
    }
    const original = buf.toString("utf8");
    let next = original;
    for (let i = 0; i < input.edits.length; i++) {
      const edit = input.edits[i]!;
      const occurrences = countOccurrences(next, edit.oldText);
      if (occurrences === 0) {
        throw new AgentError(
          "EDIT_NOT_FOUND",
          `Edit ${i + 1}: oldText was not found in the current file`,
          {
            editIndex: i,
          },
        );
      }
      if (occurrences > 1 && !edit.replaceAll) {
        throw new AgentError(
          "EDIT_AMBIGUOUS",
          `Edit ${i + 1}: oldText matches ${occurrences} locations; provide more context or set replaceAll`,
          { editIndex: i, occurrences },
        );
      }
      if (edit.replaceAll) {
        next = next.split(edit.oldText).join(edit.newText);
      } else {
        const at = next.indexOf(edit.oldText);
        next = next.slice(0, at) + edit.newText + next.slice(at + edit.oldText.length);
      }
    }
    if (next === original) {
      throw new AgentError("NO_CHANGES", "The proposed edits do not change the file");
    }
    const newHash = sha256Hex(next);
    const now = this.now();
    const proposal: PatchProposal = {
      proposalId: crypto.randomUUID(),
      workspaceId: workspace.id,
      path: resolved.relative,
      expectedHash: input.expectedHash,
      baseHash,
      newHash,
      diff: createTwoFilesPatch(
        `a/${resolved.relative}`,
        `b/${resolved.relative}`,
        original,
        next,
        "before",
        "after",
        {
          context: 3,
        },
      ),
      summary: `${input.edits.length} edit(s) to ${resolved.relative}`,
      state: "pending",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.policy.ttlMs).toISOString(),
      appliedAt: null,
    };
    this.proposals.set(proposal.proposalId, {
      proposal,
      newContent: next,
      workspaceId: workspace.id,
    });
    return this.publicCopy(proposal);
  }

  getPublic(proposalId: string, workspaceId?: string): PatchProposal {
    const entry = this.proposals.get(proposalId);
    if (!entry || (workspaceId !== undefined && entry.workspaceId !== workspaceId)) {
      throw new AgentError("PROPOSAL_NOT_FOUND", "Patch proposal not found");
    }
    return this.publicCopy(this.refresh(entry));
  }

  list(workspaceId?: string): PatchProposal[] {
    return [...this.proposals.values()]
      .filter((e) => workspaceId === undefined || e.workspaceId === workspaceId)
      .map((e) => this.publicCopy(this.refresh(e)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  removeForWorkspace(workspaceId: string): void {
    for (const [id, entry] of this.proposals) {
      if (entry.workspaceId === workspaceId) this.proposals.delete(id);
    }
  }

  /**
   * Verify the proposal is still applicable. Re-resolves the path against the
   * workspace root and checks the current file hash. Marks the proposal
   * rejected on conflict.
   */
  async prepareApply(
    proposalId: string,
    workspaceId: string,
    rootReal: string,
  ): Promise<{ proposal: PatchProposal; absolute: string; currentHash: string }> {
    const entry = this.proposals.get(proposalId);
    if (!entry || entry.workspaceId !== workspaceId) {
      throw new AgentError("PROPOSAL_NOT_FOUND", "Patch proposal not found");
    }
    const proposal = this.refresh(entry);
    if (proposal.state === "applied") {
      throw new AgentError("PROPOSAL_ALREADY_USED", "Patch proposal was already applied");
    }
    if (proposal.state === "expired") {
      throw new AgentError("PROPOSAL_EXPIRED", "Patch proposal has expired; propose it again");
    }
    if (proposal.state === "rejected") {
      throw new AgentError(
        "PATCH_CONFLICT",
        "Patch proposal was rejected because the file changed; re-read and propose again",
      );
    }
    const resolved = await resolveWorkspacePath(rootReal, proposal.path, {
      exclusions: this.policy.exclusions,
      mustExist: true,
      regularFile: true,
    });
    if (resolved.relative !== proposal.path) {
      proposal.state = "rejected";
      throw new AgentError(
        "PATCH_CONFLICT",
        "File path now resolves elsewhere; re-read the file and propose again",
      );
    }
    const buf = await fs.promises.readFile(resolved.absolute);
    const currentHash = sha256Hex(buf);
    if (currentHash !== proposal.expectedHash || currentHash !== proposal.baseHash) {
      proposal.state = "rejected";
      throw new AgentError(
        "PATCH_CONFLICT",
        "The file changed since the patch was proposed (hash mismatch). Re-read the file and propose again.",
        { currentHash },
      );
    }
    return { proposal: this.publicCopy(proposal), absolute: resolved.absolute, currentHash };
  }

  /**
   * Re-verify the hash and workspace confinement immediately before writing,
   * then write atomically (temp file in the same directory + fsync + rename).
   */
  async commit(
    proposalId: string,
    workspaceId: string,
    rootReal: string,
    expectedCurrentHash: string,
  ): Promise<PatchProposal> {
    const entry = this.proposals.get(proposalId);
    if (!entry || entry.workspaceId !== workspaceId) {
      throw new AgentError("PROPOSAL_NOT_FOUND", "Patch proposal not found");
    }
    const proposal = entry.proposal;
    if (proposal.state !== "pending") {
      throw new AgentError("PROPOSAL_NOT_AVAILABLE", `Proposal is ${proposal.state}`);
    }
    // Re-check the canonical target right before writing.
    const resolved = await resolveWorkspacePath(rootReal, proposal.path, {
      exclusions: this.policy.exclusions,
      mustExist: true,
      regularFile: true,
    });
    if (resolved.relative !== proposal.path) {
      proposal.state = "rejected";
      throw new AgentError("PATCH_CONFLICT", "File path changed before the write could be applied");
    }
    const existing = await fs.promises.readFile(resolved.absolute);
    const currentHash = sha256Hex(existing);
    if (currentHash !== expectedCurrentHash || currentHash !== proposal.baseHash) {
      proposal.state = "rejected";
      throw new AgentError(
        "PATCH_CONFLICT",
        "The file changed before the patch could be applied; re-read and propose again",
      );
    }
    const st = await fs.promises.stat(resolved.absolute);
    const mode = st.mode & 0o777;
    const dir = path.dirname(resolved.absolute);
    const base = path.basename(resolved.absolute);
    const tmp = path.join(dir, `.${base}.ccp-${crypto.randomBytes(6).toString("hex")}.tmp`);
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(tmp, "wx", mode);
      await handle.writeFile(entry.newContent, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(tmp, resolved.absolute);
      try {
        const dirHandle = await fs.promises.open(dir, "r");
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch {
        // Directory fsync is best-effort (not supported on Windows).
      }
    } catch (err) {
      try {
        if (handle) await handle.close();
      } catch {
        /* ignore */
      }
      try {
        await fs.promises.unlink(tmp);
      } catch {
        /* ignore */
      }
      throw err;
    }
    proposal.state = "applied";
    proposal.appliedAt = this.now().toISOString();
    return this.publicCopy(proposal);
  }
}
