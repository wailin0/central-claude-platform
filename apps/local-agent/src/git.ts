import { spawn } from "node:child_process";
import { resolveWorkspacePath, type ExclusionMatcher } from "@ccp/validation";
import type { AgentLimits } from "./config.js";
import { AgentError } from "./errors.js";
import { throwIfAborted, type FsPolicy } from "./filesystem.js";
import type { AgentWorkspace } from "./workspace.js";
import { resolveWorkspaceRoot } from "./filesystem.js";

const GIT_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "windir",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "ComSpec",
  "PATHEXT",
] as const;

function buildGitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GIT_ENV_KEYS) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_PAGER = "cat";
  env.LC_ALL = "C";
  return env;
}

function killTree(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* gone */
    }
  }
}

type GitRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
};

export function runGit(
  cwd: string,
  args: string[],
  opts: {
    timeoutMs: number;
    maxStdoutBytes: number;
    signal?: AbortSignal;
    maxStderrBytes?: number;
  },
): Promise<GitRunResult> {
  return new Promise<GitRunResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new AgentError("CANCELLED", "Operation was cancelled"));
      return;
    }
    const child = spawn("git", args, {
      cwd,
      env: buildGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const maxStderr = opts.maxStderrBytes ?? 64 * 1024;

    const finish = (result: GitRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const terminate = () => {
      if (child.pid) {
        killTree(child.pid, "SIGTERM");
        const hardKill = setTimeout(() => {
          if (child.pid) killTree(child.pid, "SIGKILL");
        }, 1000);
        hardKill.unref?.();
      }
    };

    const onAbort = () => {
      cancelled = true;
      terminate();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes >= opts.maxStdoutBytes) {
        truncated = true;
        return;
      }
      const remaining = opts.maxStdoutBytes - outBytes;
      if (chunk.byteLength > remaining) {
        outChunks.push(chunk.subarray(0, remaining));
        outBytes += remaining;
        truncated = true;
      } else {
        outChunks.push(chunk);
        outBytes += chunk.byteLength;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= maxStderr) return;
      const remaining = maxStderr - errBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(slice);
      errBytes += slice.byteLength;
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(new AgentError("GIT_UNAVAILABLE", `Could not run git: ${err.message}`));
    });
    child.once("close", (code) => {
      finish({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        truncated,
        timedOut,
        cancelled,
      });
    });
  });
}

function throwGitFailure(res: GitRunResult): never {
  if (res.cancelled) throw new AgentError("CANCELLED", "Operation was cancelled");
  if (res.timedOut) throw new AgentError("GIT_TIMEOUT", "Git command timed out");
  if (/not a git repository/i.test(res.stderr)) {
    throw new AgentError("NOT_A_GIT_REPOSITORY", "Workspace is not a Git repository");
  }
  throw new AgentError(
    "GIT_ERROR",
    `git failed: ${res.stderr.trim().slice(0, 500) || `exit code ${res.exitCode}`}`,
  );
}

export type GitStatusFile = { path: string; status: string; originalPath?: string };

export type GitStatusResult = {
  workspaceId: string;
  isGitRepository: true;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitStatusFile[];
  clean: boolean;
};

export async function gitStatus(
  workspace: AgentWorkspace,
  policy: FsPolicy,
  signal?: AbortSignal,
): Promise<GitStatusResult> {
  throwIfAborted(signal);
  const root = await resolveWorkspaceRoot(workspace);
  const res = await runGit(root, ["status", "--porcelain=v1", "-z", "-b"], {
    timeoutMs: policy.limits.gitTimeoutMs,
    maxStdoutBytes: 512 * 1024,
    signal,
  });
  if (res.cancelled) throw new AgentError("CANCELLED", "Operation was cancelled");
  if (res.timedOut) throw new AgentError("GIT_TIMEOUT", "git status timed out");
  if (res.exitCode !== 0) throwGitFailure(res);

  const tokens = res.stdout.split("\0");
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  let idx = 0;
  if (tokens.length > 0 && tokens[0]!.startsWith("## ")) {
    const header = tokens[0]!.slice(3);
    idx = 1;
    const noCommits = /^No commits yet on (.+)$/.exec(header);
    if (noCommits) {
      branch = noCommits[1]!.trim();
    } else {
      const namePart = header.split(" [")[0]!;
      const arrow = namePart.indexOf("...");
      branch = arrow >= 0 ? namePart.slice(0, arrow) : namePart;
      if (branch.startsWith("HEAD (no branch)")) branch = "HEAD";
      const ab = /\[(.+)\]/.exec(header);
      if (ab) {
        const aheadM = /ahead (\d+)/.exec(ab[1]!);
        const behindM = /behind (\d+)/.exec(ab[1]!);
        if (aheadM) ahead = Number(aheadM[1]);
        if (behindM) behind = Number(behindM[1]);
      }
    }
  }

  const files: GitStatusFile[] = [];
  while (idx < tokens.length) {
    const token = tokens[idx++]!;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (status.includes("R") || status.includes("C")) {
      const original = tokens[idx++] ?? "";
      files.push({ path: filePath, status, originalPath: original });
    } else {
      files.push({ path: filePath, status });
    }
  }

  workspace.lastSeenAt = new Date().toISOString();
  return {
    workspaceId: workspace.id,
    isGitRepository: true,
    branch,
    ahead,
    behind,
    files,
    clean: files.length === 0,
  };
}

export type GitDiffResult = {
  workspaceId: string;
  diff: string;
  truncated: boolean;
  staged: boolean;
};

export async function gitDiff(
  workspace: AgentWorkspace,
  args: { path?: string; staged?: boolean },
  policy: FsPolicy,
  signal?: AbortSignal,
): Promise<GitDiffResult> {
  throwIfAborted(signal);
  const root = await resolveWorkspaceRoot(workspace);
  let relPath: string | undefined;
  if (args.path !== undefined) {
    const resolved = await resolveWorkspacePath(root, args.path, {
      exclusions: policy.exclusions,
      mustExist: false,
    });
    relPath = resolved.relative === "." ? "." : resolved.relative;
  }
  const gitArgs = ["diff", "--no-color"];
  if (args.staged) gitArgs.push("--cached");
  gitArgs.push("--");
  if (relPath) gitArgs.push(relPath);
  const res = await runGit(root, gitArgs, {
    timeoutMs: policy.limits.gitTimeoutMs,
    maxStdoutBytes: policy.limits.maxDiffBytes,
    signal,
  });
  if (res.cancelled) throw new AgentError("CANCELLED", "Operation was cancelled");
  if (res.timedOut) throw new AgentError("GIT_TIMEOUT", "git diff timed out");
  if (res.exitCode !== 0) throwGitFailure(res);
  workspace.lastSeenAt = new Date().toISOString();
  return {
    workspaceId: workspace.id,
    diff: res.stdout,
    truncated: res.truncated,
    staged: args.staged === true,
  };
}

export type { AgentLimits, ExclusionMatcher };
