import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalAgent } from "../src/agent.js";
import { FileCredentialStore } from "../src/credentials.js";
import { AgentError } from "../src/errors.js";
import {
  buildFsPolicy,
  listWorkspaceFiles,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "../src/filesystem.js";
import { gitDiff, gitStatus } from "../src/git.js";
import { ProposalStore } from "../src/patch.js";
import { buildTaskEnv, resolveTask } from "../src/task-runner.js";
import { WorkspaceRegistry } from "../src/workspace.js";
import { normalizeServerUrl, websocketUrlFor } from "../src/config.js";

let tmp: string;
let workspaceDir: string;
let agent: LocalAgent;

const sha256 = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");

function errorCode(err: unknown): string | undefined {
  return err instanceof AgentError ? err.code : (err as { code?: string } | undefined)?.code;
}

async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    return errorCode(err);
  }
  return undefined;
}

beforeEach(async () => {
  tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-agent-"));
  workspaceDir = path.join(tmp, "project");
  await fs.promises.mkdir(path.join(workspaceDir, "src"), { recursive: true });
  await fs.promises.mkdir(path.join(workspaceDir, "node_modules", "pkg"), { recursive: true });
  await fs.promises.mkdir(path.join(workspaceDir, "secrets"), { recursive: true });
  await fs.promises.writeFile(
    path.join(workspaceDir, "src", "app.ts"),
    "const greeting = 'hello';\nconsole.log(greeting);\n",
  );
  await fs.promises.writeFile(
    path.join(workspaceDir, "README.md"),
    "# Demo\nhello world\nfind me\n",
  );
  await fs.promises.writeFile(path.join(workspaceDir, ".env"), "API_KEY=supersecret\n");
  await fs.promises.writeFile(
    path.join(workspaceDir, "node_modules", "pkg", "index.js"),
    "hello from dependency\n",
  );
  await fs.promises.writeFile(path.join(workspaceDir, "secrets", "prod.json"), '{"hello": true}\n');
  await fs.promises.writeFile(path.join(workspaceDir, "big.txt"), "x".repeat(2048));

  const home = path.join(tmp, "agent-home");
  agent = new LocalAgent({
    env: {},
    config: {
      homeDir: home,
      autoConnect: false,
      credentialStore: "file",
      limits: { maxReadBytes: 1024, maxSearchFileBytes: 1024 },
    },
    credentialStore: new FileCredentialStore(path.join(home, "credentials")),
  });
});

afterEach(async () => {
  await agent.stop().catch(() => {});
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

describe("config", () => {
  it("requires https except for loopback and rejects credentials in URLs", () => {
    expect(normalizeServerUrl("https://cc.example.com/")).toBe("https://cc.example.com");
    expect(normalizeServerUrl("https://cc.example.com/base/")).toBe("https://cc.example.com/base");
    expect(normalizeServerUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeServerUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(() => normalizeServerUrl("http://cc.example.com")).toThrow(/https/);
    expect(() => normalizeServerUrl("https://user:pass@cc.example.com")).toThrow(/credentials/);
    expect(() => normalizeServerUrl("https://cc.example.com?x=1")).toThrow(/query/);
    expect(() => normalizeServerUrl("ftp://cc.example.com")).toThrow(/https/);
    expect(websocketUrlFor("https://cc.example.com")).toBe("wss://cc.example.com/ws");
    expect(websocketUrlFor("http://127.0.0.1:3000")).toBe("ws://127.0.0.1:3000/ws");
  });
});

describe("workspace registry", () => {
  it("canonicalises folders, deduplicates, persists and unregisters", async () => {
    const home = path.join(tmp, "registry-home");
    const reg = new WorkspaceRegistry(home);
    const ws = await reg.register(workspaceDir, "Demo");
    expect(ws.canonicalLocalPath).toBe(await fs.promises.realpath(workspaceDir));
    expect(ws.displayName).toBe("Demo");
    expect(ws.tasks.length).toBeGreaterThan(0);

    const again = await reg.register(workspaceDir);
    expect(again.id).toBe(ws.id);

    const reloaded = new WorkspaceRegistry(home);
    expect(reloaded.get(ws.id)?.canonicalLocalPath).toBe(ws.canonicalLocalPath);

    expect(reloaded.unregister(ws.id)).toBe(true);
    expect(new WorkspaceRegistry(home).get(ws.id)).toBeUndefined();
    expect(await rejectionCode(reg.register(path.join(tmp, "does-not-exist")))).toBe(
      "WORKSPACE_PATH_UNAVAILABLE",
    );
  });

  it("refuses to register a file", async () => {
    const reg = new WorkspaceRegistry(path.join(tmp, "registry-home-2"));
    expect(await rejectionCode(reg.register(path.join(workspaceDir, "README.md")))).toBe(
      "NOT_A_DIRECTORY",
    );
  });
});

describe("file operations", () => {
  it("reads text files with hash metadata and rejects large/binary/excluded/traversal paths", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const policy = buildFsPolicy(agent.config.limits, agent.config.exclusions);

    const read = await readWorkspaceFile(ws, "README.md", policy);
    expect(read.path).toBe("README.md");
    expect(read.content).toBe("# Demo\nhello world\nfind me\n");
    expect(read.sha256).toBe(sha256(read.content));
    expect(read.size).toBe(Buffer.byteLength(read.content));

    expect(await rejectionCode(readWorkspaceFile(ws, "big.txt", policy))).toBe("FILE_TOO_LARGE");
    expect(await rejectionCode(readWorkspaceFile(ws, ".env", policy))).toBe("EXCLUDED_PATH");
    expect(await rejectionCode(readWorkspaceFile(ws, "secrets/prod.json", policy))).toBe(
      "EXCLUDED_PATH",
    );
    expect(await rejectionCode(readWorkspaceFile(ws, "../outside.txt", policy))).toBe(
      "PATH_TRAVERSAL",
    );
    expect(await rejectionCode(readWorkspaceFile(ws, "/etc/passwd", policy))).toBe("ABSOLUTE_PATH");
    expect(await rejectionCode(readWorkspaceFile(ws, "missing.txt", policy))).toBe("NOT_FOUND");

    await fs.promises.writeFile(path.join(workspaceDir, "bin.dat"), Buffer.from([1, 0, 2, 3]));
    expect(await rejectionCode(readWorkspaceFile(ws, "bin.dat", policy))).toBe("BINARY_FILE");
  });

  it("rejects symlinks that escape the workspace and skips symlinks in listings", async () => {
    const outside = path.join(tmp, "outside.txt");
    await fs.promises.writeFile(outside, "outside secret");
    await fs.promises.symlink(outside, path.join(workspaceDir, "src", "escape.txt"));
    await fs.promises.symlink(
      path.join(workspaceDir, "README.md"),
      path.join(workspaceDir, "src", "alias.md"),
    );
    const ws = await agent.registry.register(workspaceDir);
    const policy = buildFsPolicy(agent.config.limits, agent.config.exclusions);

    expect(await rejectionCode(readWorkspaceFile(ws, "src/escape.txt", policy))).toBe(
      "SYMLINK_ESCAPE",
    );
    const alias = await readWorkspaceFile(ws, "src/alias.md", policy);
    expect(alias.path).toBe("README.md");

    const listing = await listWorkspaceFiles(ws, { maxDepth: 4, maxResults: 100 }, policy);
    const paths = listing.entries.map((e) => e.path);
    expect(paths).toContain("README.md");
    expect(paths).toContain("src/app.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("node_modules");
    expect(paths).not.toContain("secrets");
    expect(paths).not.toContain("src/escape.txt");
    expect(paths).not.toContain("src/alias.md");
    expect(listing.truncated).toBe(false);
  });

  it("searches allowed text files while skipping excluded, binary and oversized files", async () => {
    await fs.promises.writeFile(
      path.join(workspaceDir, "src", "binary.bin"),
      Buffer.from([0, 104, 101, 108, 108, 111]),
    );
    const ws = await agent.registry.register(workspaceDir);
    const policy = buildFsPolicy(agent.config.limits, agent.config.exclusions);

    const res = await searchWorkspaceFiles(ws, { query: "hello" }, policy);
    const paths = res.matches.map((m) => m.path);
    expect(paths).toContain("README.md");
    expect(paths).toContain("src/app.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("node_modules/pkg/index.js");
    expect(paths).not.toContain("secrets/prod.json");
    expect(paths).not.toContain("src/binary.bin");
    expect(res.matches.every((m) => typeof m.line === "number" && m.snippet.length <= 300)).toBe(
      true,
    );

    const regex = await searchWorkspaceFiles(ws, { query: "find\\s+me", regex: true }, policy);
    expect(regex.matches.map((m) => m.path)).toEqual(["README.md"]);

    const filtered = await searchWorkspaceFiles(ws, { query: "hello", include: "src/**" }, policy);
    expect(filtered.matches.every((m) => m.path.startsWith("src/"))).toBe(true);

    expect(await rejectionCode(searchWorkspaceFiles(ws, { query: "(", regex: true }, policy))).toBe(
      "INVALID_SEARCH_PATTERN",
    );
  });
});

describe("git operations", () => {
  it("reports non-repositories cleanly and reads status/diff in repositories", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const policy = buildFsPolicy(agent.config.limits, agent.config.exclusions);
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }
    expect(await rejectionCode(gitStatus(ws, policy))).toBe("NOT_A_GIT_REPOSITORY");

    const gitDir = path.join(tmp, "git-project");
    await fs.promises.mkdir(path.join(gitDir, "src"), { recursive: true });
    await fs.promises.writeFile(path.join(gitDir, "README.md"), "# Demo\nhello world\nfind me\n");
    await fs.promises.writeFile(path.join(gitDir, "src", "app.ts"), "export const x = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    execFileSync("git", ["add", "README.md", "src/app.ts"], { cwd: gitDir });
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
      { cwd: gitDir },
    );
    const gitWs = await agent.registry.register(gitDir);
    let status = await gitStatus(gitWs, policy);
    expect(status.isGitRepository).toBe(true);
    expect(status.clean).toBe(true);
    expect(status.files).toEqual([]);

    await fs.promises.writeFile(
      path.join(gitDir, "README.md"),
      "# Demo\nhello universe\nfind me\n",
    );
    await fs.promises.writeFile(path.join(gitDir, "new-file.txt"), "untracked\n");
    status = await gitStatus(gitWs, policy);
    expect(status.clean).toBe(false);
    expect(status.files.map((f) => f.path).sort()).toEqual(["README.md", "new-file.txt"]);

    const diff = await gitDiff(gitWs, {}, policy);
    expect(diff.diff).toContain("-hello world");
    expect(diff.diff).toContain("+hello universe");
    expect(diff.staged).toBe(false);
    const scoped = await gitDiff(gitWs, { path: "README.md" }, policy);
    expect(scoped.diff).toContain("README.md");
    expect(scoped.diff).not.toContain("new-file.txt");
    expect(await rejectionCode(gitDiff(gitWs, { path: "../x" }, policy))).toBe("PATH_TRAVERSAL");
  });
});

describe("patch proposals", () => {
  async function propose(
    store: ProposalStore,
    ws: Awaited<ReturnType<WorkspaceRegistry["register"]>>,
    edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }>,
    file = "README.md",
  ) {
    const root = await fs.promises.realpath(workspaceDir);
    const expectedHash = sha256(await fs.promises.readFile(path.join(workspaceDir, file)));
    return store.propose(ws, root, { path: file, expectedHash, edits });
  }

  it("creates a proposal with a unified diff and applies it atomically once", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const root = await fs.promises.realpath(workspaceDir);
    const proposal = await propose(agent.proposals, ws, [
      { oldText: "hello world", newText: "hello patched" },
    ]);
    expect(proposal.state).toBe("pending");
    expect(proposal.diff).toContain("-hello world");
    expect(proposal.diff).toContain("+hello patched");
    expect(proposal.expectedHash).toBe(proposal.baseHash);
    expect(proposal.newHash).not.toBe(proposal.baseHash);

    const prepared = await agent.proposals.prepareApply(proposal.proposalId, ws.id, root);
    expect(prepared.currentHash).toBe(proposal.expectedHash);
    const applied = await agent.proposals.commit(
      proposal.proposalId,
      ws.id,
      root,
      prepared.currentHash,
    );
    expect(applied.state).toBe("applied");
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toBe(
      "# Demo\nhello patched\nfind me\n",
    );
    expect(
      await rejectionCode(
        agent.proposals.commit(proposal.proposalId, ws.id, root, proposal.baseHash),
      ),
    ).toBe("PROPOSAL_NOT_AVAILABLE");
    expect(
      await rejectionCode(agent.proposals.prepareApply(proposal.proposalId, ws.id, root)),
    ).toBe("PROPOSAL_ALREADY_USED");
  });

  it("rejects hash mismatch, missing/ambiguous edits, no-op edits and invalid targets", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const root = await fs.promises.realpath(workspaceDir);
    const staleHash = sha256("not the current content");
    expect(
      await rejectionCode(
        agent.proposals.propose(ws, root, {
          path: "README.md",
          expectedHash: staleHash,
          edits: [{ oldText: "hello", newText: "x" }],
        }),
      ),
    ).toBe("PATCH_CONFLICT");
    expect(
      await rejectionCode(propose(agent.proposals, ws, [{ oldText: "not present", newText: "x" }])),
    ).toBe("EDIT_NOT_FOUND");
    expect(
      await rejectionCode(propose(agent.proposals, ws, [{ oldText: "e", newText: "E" }])),
    ).toBe("EDIT_AMBIGUOUS");
    expect(
      await rejectionCode(
        propose(agent.proposals, ws, [{ oldText: "hello world", newText: "hello world" }]),
      ),
    ).toBe("NO_CHANGES");
    expect(
      await rejectionCode(
        propose(agent.proposals, ws, [{ oldText: "hello", newText: "hi" }], ".env"),
      ),
    ).toBe("EXCLUDED_PATH");
    expect(
      await rejectionCode(
        (async () => {
          const r = await fs.promises.realpath(workspaceDir);
          return agent.proposals.propose(ws, r, {
            path: "../x",
            expectedHash: sha256("x"),
            edits: [{ oldText: "a", newText: "b" }],
          });
        })(),
      ),
    ).toBe("PATH_TRAVERSAL");

    const all = await propose(agent.proposals, ws, [
      { oldText: "e", newText: "E", replaceAll: true },
    ]);
    expect((all.baseHash, all.diff)).toBeTruthy();
  });

  it("rejects on conflict when the file changes after proposal and expires stale proposals", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new ProposalStore({
      ttlMs: 60_000,
      maxFileBytes: 1024 * 1024,
      exclusions: buildFsPolicy(agent.config.limits, agent.config.exclusions).exclusions,
      clock: () => now,
    });
    const ws = await agent.registry.register(workspaceDir);
    const root = await fs.promises.realpath(workspaceDir);

    const conflict = await propose(store, ws, [
      { oldText: "hello world", newText: "hello patched" },
    ]);
    await fs.promises.writeFile(
      path.join(workspaceDir, "README.md"),
      "# Demo\nchanged elsewhere\nfind me\n",
    );
    expect(await rejectionCode(store.prepareApply(conflict.proposalId, ws.id, root))).toBe(
      "PATCH_CONFLICT",
    );
    expect(store.getPublic(conflict.proposalId, ws.id).state).toBe("rejected");
    expect(await rejectionCode(store.prepareApply(conflict.proposalId, ws.id, root))).toBe(
      "PATCH_CONFLICT",
    );

    await fs.promises.writeFile(
      path.join(workspaceDir, "README.md"),
      "# Demo\nhello world\nfind me\n",
    );
    const expiring = await propose(store, ws, [{ oldText: "hello world", newText: "hello later" }]);
    now = new Date("2026-01-01T00:02:00.000Z");
    expect(store.getPublic(expiring.proposalId, ws.id).state).toBe("expired");
    expect(await rejectionCode(store.prepareApply(expiring.proposalId, ws.id, root))).toBe(
      "PROPOSAL_EXPIRED",
    );
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toContain(
      "hello world",
    );
  });
});

describe("task allowlist and env", () => {
  it("only allows configured tasks and rejects extra args unless explicitly allowed", () => {
    const tasks = [
      {
        id: "ok",
        label: "ok",
        command: "echo",
        args: ["hi"],
        mayModifyFiles: false,
        timeoutMs: 1000,
        expectedSideEffects: "none",
      },
      {
        id: "extra",
        label: "extra",
        command: "echo",
        args: ["hi"],
        allowExtraArgs: true,
        mayModifyFiles: false,
        timeoutMs: 1000,
        expectedSideEffects: "none",
      },
    ];
    expect(resolveTask(tasks, "ok").args).toEqual(["hi"]);
    expect(
      errorCode(
        (() => {
          try {
            resolveTask(tasks, "rm-rf");
          } catch (e) {
            return e;
          }
        })(),
      ),
    ).toBe("TASK_NOT_ALLOWED");
    expect(
      errorCode(
        (() => {
          try {
            resolveTask(tasks, "ok", ["--flag"]);
          } catch (e) {
            return e;
          }
        })(),
      ),
    ).toBe("TASK_ARGS_NOT_ALLOWED");
    expect(resolveTask(tasks, "extra", ["--flag"]).args).toEqual(["hi", "--flag"]);
    expect(
      errorCode(
        (() => {
          try {
            resolveTask(tasks, "extra", ["a\0b"]);
          } catch (e) {
            return e;
          }
        })(),
      ),
    ).toBe("INVALID_ARGUMENTS");
  });

  it("builds a scrubbed task environment", () => {
    const env = buildTaskEnv({
      PATH: "/bin",
      HOME: "/home/u",
      CCP_OWNER_TOKEN: "secret",
      CCP_BRIDGE_TOKEN: "bridge",
      ANTHROPIC_API_KEY: "sk-ant",
      AWS_SECRET_ACCESS_KEY: "aws",
    });
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/home/u");
    expect(env.CCP_OWNER_TOKEN).toBeUndefined();
    expect(env.CCP_BRIDGE_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });
});

describe("operations with local approvals", () => {
  it("applies a patch only after local approval and denies when rejected", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const read = await agent.operations.execute({
      op: "file.read",
      workspaceId: ws.id,
      path: "README.md",
    });
    void read;

    const proposed = (await agent.operations.execute({
      op: "file.proposePatch",
      workspaceId: ws.id,
      path: "README.md",
      expectedHash: sha256(await fs.promises.readFile(path.join(workspaceDir, "README.md"))),
      edits: [{ oldText: "hello world", newText: "hello approved" }],
    })) as { proposalId: string };
    expect(proposed.proposalId).toBeTruthy();

    const pending = agent.operations.execute({
      op: "file.applyPatch",
      workspaceId: ws.id,
      proposalId: proposed.proposalId,
    });
    // Wait for the approval card to appear.
    let approval = agent.approvals.list().find((a) => a.state === "pending");
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 10));
      approval = agent.approvals.list().find((a) => a.state === "pending");
    }
    expect(approval?.kind).toBe("patch");
    expect(approval?.patch?.diff).toContain("+hello approved");

    // File must be untouched while waiting for the user.
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toContain(
      "hello world",
    );

    agent.decideApproval(approval!.approvalId, "approve");
    const result = (await pending) as { applied: boolean; path: string; sha256: string };
    expect(result.applied).toBe(true);
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toContain(
      "hello approved",
    );
    expect(agent.approvals.get(approval!.approvalId)?.state).toBe("approved");

    // A second proposal that the user denies leaves the file untouched.
    const second = (await agent.operations.execute({
      op: "file.proposePatch",
      workspaceId: ws.id,
      path: "README.md",
      expectedHash: sha256(await fs.promises.readFile(path.join(workspaceDir, "README.md"))),
      edits: [{ oldText: "hello approved", newText: "hello denied" }],
    })) as { proposalId: string };
    const denied = agent.operations.execute({
      op: "file.applyPatch",
      workspaceId: ws.id,
      proposalId: second.proposalId,
    });
    let approval2 = agent.approvals.list().find((a) => a.state === "pending");
    for (let i = 0; i < 50 && !approval2; i++) {
      await new Promise((r) => setTimeout(r, 10));
      approval2 = agent.approvals.list().find((a) => a.state === "pending");
    }
    agent.decideApproval(approval2!.approvalId, "deny", "not now");
    expect(await rejectionCode(denied)).toBe("APPROVAL_DENIED");
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toContain(
      "hello approved",
    );
    expect(agent.approvals.get(approval2!.approvalId)?.decisionReason).toBe("not now");
  });

  it("runs allowlisted tasks only with approval, with scrubbed env and bounded output", async () => {
    const ws = await agent.registry.register(workspaceDir);
    ws.tasks.push(
      {
        id: "print",
        label: "print",
        command: process.execPath,
        args: [
          "-e",
          "console.log('task-output'); console.error(process.env.CCP_OWNER_TOKEN ?? 'no-secret')",
        ],
        mayModifyFiles: false,
        timeoutMs: 10_000,
        expectedSideEffects: "none",
      },
      {
        id: "echo-extra",
        label: "echo extra",
        command: process.execPath,
        args: ["-e", "console.log(process.argv.slice(1).join(','))", "--"],
        allowExtraArgs: true,
        mayModifyFiles: false,
        timeoutMs: 10_000,
        expectedSideEffects: "none",
      },
      {
        id: "spam",
        label: "spam",
        command: process.execPath,
        args: ["-e", "process.stdout.write('z'.repeat(300000)); setTimeout(() => {}, 5000)"],
        mayModifyFiles: false,
        timeoutMs: 1200,
        expectedSideEffects: "none",
      },
    );

    expect(
      await rejectionCode(
        agent.operations.execute({ op: "task.run", workspaceId: ws.id, taskId: "rm-rf" }),
      ),
    ).toBe("TASK_NOT_ALLOWED");

    expect(
      await rejectionCode(
        agent.operations.execute({
          op: "task.run",
          workspaceId: ws.id,
          taskId: "print",
          args: ["x"],
        }),
      ),
    ).toBe("TASK_ARGS_NOT_ALLOWED");

    const running = agent.operations.execute({
      op: "task.run",
      workspaceId: ws.id,
      taskId: "print",
    });
    let approval = agent.approvals.list().find((a) => a.state === "pending");
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 10));
      approval = agent.approvals.list().find((a) => a.state === "pending");
    }
    expect(approval?.kind).toBe("task");
    expect(approval?.task?.command).toBe(process.execPath);
    agent.decideApproval(approval!.approvalId, "approve");
    const result = (await running) as {
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
    };
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("task-output");
    expect(result.stderr).toContain("no-secret");
    expect(result.stderr).not.toContain("undefined");

    const extra = agent.operations.execute({
      op: "task.run",
      workspaceId: ws.id,
      taskId: "echo-extra",
      args: ["--extra"],
    });
    let approvalExtra = agent.approvals.list().find((a) => a.state === "pending");
    for (let i = 0; i < 50 && !approvalExtra; i++) {
      await new Promise((r) => setTimeout(r, 10));
      approvalExtra = agent.approvals.list().find((a) => a.state === "pending");
    }
    expect(approvalExtra?.task?.args).toContain("--extra");
    agent.decideApproval(approvalExtra!.approvalId, "approve");
    const extraResult = (await extra) as { stdout: string };
    expect(extraResult.stdout.trim()).toBe("--extra");

    // Output cap + timeout kill.
    process.env.CCP_OWNER_TOKEN = "should-not-be-inherited";
    const spam = agent.operations.execute({ op: "task.run", workspaceId: ws.id, taskId: "spam" });
    let approval2 = agent.approvals.list().find((a) => a.state === "pending");
    for (let i = 0; i < 50 && !approval2; i++) {
      await new Promise((r) => setTimeout(r, 10));
      approval2 = agent.approvals.list().find((a) => a.state === "pending");
    }
    agent.decideApproval(approval2!.approvalId, "approve");
    const spamResult = (await spam) as {
      stdout: string;
      stdoutTruncated: boolean;
      timedOut: boolean;
    };
    expect(spamResult.timedOut).toBe(true);
    expect(spamResult.stdoutTruncated).toBe(true);
    expect(spamResult.stdout.length).toBe(agent.config.limits.maxTaskOutputBytes);
    delete process.env.CCP_OWNER_TOKEN;
  }, 15_000);

  it("cancels pending approvals through an AbortSignal", async () => {
    const ws = await agent.registry.register(workspaceDir);
    const proposed = (await agent.operations.execute({
      op: "file.proposePatch",
      workspaceId: ws.id,
      path: "README.md",
      expectedHash: sha256(await fs.promises.readFile(path.join(workspaceDir, "README.md"))),
      edits: [{ oldText: "hello world", newText: "hello cancelled" }],
    })) as { proposalId: string };
    const controller = new AbortController();
    const pending = agent.operations.execute(
      { op: "file.applyPatch", workspaceId: ws.id, proposalId: proposed.proposalId },
      controller.signal,
    );
    for (let i = 0; i < 50 && agent.approvals.pendingCount() === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(agent.approvals.pendingCount()).toBe(1);
    controller.abort();
    expect(await rejectionCode(pending)).toBe("CANCELLED");
    expect(agent.approvals.list().find((a) => a.kind === "patch")?.state).toBe("cancelled");
    expect(await fs.promises.readFile(path.join(workspaceDir, "README.md"), "utf8")).toContain(
      "hello world",
    );
  });
});
