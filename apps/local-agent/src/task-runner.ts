import { spawn } from "node:child_process";
import type { TaskDefinition } from "@ccp/shared-types";
import { AgentError } from "./errors.js";

export type TaskRunResult = {
  taskId: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
};

export function killTaskTree(pid: number, signal: NodeJS.Signals): void {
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

/** Build a clean environment for tasks: no inherited gateway/agent secrets. */
export function buildTaskEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keys = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "USERPROFILE",
    "SystemRoot",
    "windir",
    "ComSpec",
    "PATHEXT",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.CI = "1";
  env.NO_COLOR = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false";
  return env;
}

export type ResolvedTask = {
  task: TaskDefinition;
  command: string;
  args: string[];
};

/** Validate the allowlisted task and any extra arguments before asking for approval. */
export function resolveTask(
  workspaceTasks: TaskDefinition[],
  taskId: string,
  extraArgs?: string[],
): ResolvedTask {
  const task = workspaceTasks.find((t) => t.id === taskId);
  if (!task) {
    throw new AgentError(
      "TASK_NOT_ALLOWED",
      `Task '${taskId}' is not in this workspace's allowlist`,
      {
        allowedTaskIds: workspaceTasks.map((t) => t.id),
      },
    );
  }
  const extra = extraArgs ?? [];
  if (extra.length > 0 && task.allowExtraArgs !== true) {
    throw new AgentError(
      "TASK_ARGS_NOT_ALLOWED",
      `Task '${taskId}' does not accept extra arguments`,
    );
  }
  for (const arg of extra) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new AgentError("INVALID_ARGUMENTS", "Task arguments must be plain strings");
    }
  }
  return { task, command: task.command, args: [...task.args, ...extra] };
}

export function runTaskCommand(opts: {
  resolved: ResolvedTask;
  cwd: string;
  maxOutputBytes: number;
  signal?: AbortSignal;
}): Promise<TaskRunResult> {
  const { resolved, cwd, maxOutputBytes, signal } = opts;
  const { task, command, args } = resolved;

  if (signal?.aborted) {
    return Promise.reject(new AgentError("CANCELLED", "Operation was cancelled"));
  }
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    return Promise.reject(new AgentError("RUN_AS_ROOT", "Tasks must not run as root"));
  }
  const timeoutMs = Math.max(
    1000,
    Math.min(task.timeoutMs > 0 ? task.timeoutMs : 120_000, 1_800_000),
  );

  return new Promise<TaskRunResult>((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd,
      env: buildTaskEnv(),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const terminate = () => {
      if (!child.pid) return;
      killTaskTree(child.pid, "SIGTERM");
      hardKillTimer = setTimeout(() => {
        if (child.pid) killTaskTree(child.pid, "SIGKILL");
      }, 2000);
      hardKillTimer.unref?.();
    };

    const onAbort = () => {
      cancelled = true;
      terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - outBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      outChunks.push(slice);
      outBytes += slice.byteLength;
      if (slice.byteLength < chunk.byteLength) stdoutTruncated = true;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - errBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(slice);
      errBytes += slice.byteLength;
      if (slice.byteLength < chunk.byteLength) stderrTruncated = true;
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new AgentError("TASK_START_FAILED", `Could not start task '${task.id}': ${err.message}`),
      );
    });

    child.once("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        taskId: task.id,
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
      });
    });
  });
}
