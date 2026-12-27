import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_TASKS, type TaskDefinition } from "@ccp/shared-types";
import { AgentError } from "./errors.js";

export type AgentWorkspace = {
  id: string;
  displayName: string;
  canonicalLocalPath: string;
  createdAt: string;
  lastSeenAt: string | null;
  enabled: boolean;
  tasks: TaskDefinition[];
};

type PersistedWorkspaces = {
  version: 1;
  workspaces: AgentWorkspace[];
};

function cloneDefaultTasks(): TaskDefinition[] {
  return DEFAULT_TASKS.map((t) => ({ ...t, args: [...t.args] }));
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/** Owns the set of local folders the agent is allowed to touch. */
export class WorkspaceRegistry {
  private readonly filePath: string;
  private readonly workspaces = new Map<string, AgentWorkspace>();

  constructor(
    homeDir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.filePath = path.join(homeDir, "workspaces.json");
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedWorkspaces>;
      if (!Array.isArray(parsed.workspaces)) return;
      for (const ws of parsed.workspaces) {
        if (
          ws &&
          typeof ws.id === "string" &&
          typeof ws.canonicalLocalPath === "string" &&
          typeof ws.displayName === "string"
        ) {
          this.workspaces.set(ws.id, {
            ...ws,
            enabled: ws.enabled !== false,
            lastSeenAt: ws.lastSeenAt ?? null,
            tasks: Array.isArray(ws.tasks) && ws.tasks.length > 0 ? ws.tasks : cloneDefaultTasks(),
          });
        }
      }
    } catch {
      // Corrupt file: start empty rather than guessing permissions.
    }
  }

  private persist(): void {
    atomicWriteJson(this.filePath, {
      version: 1,
      workspaces: [...this.workspaces.values()],
    } satisfies PersistedWorkspaces);
  }

  list(): AgentWorkspace[] {
    return [...this.workspaces.values()];
  }

  get(id: string): AgentWorkspace | undefined {
    return this.workspaces.get(id);
  }

  async register(folderPath: string, displayName?: string): Promise<AgentWorkspace> {
    if (!folderPath || folderPath.includes("\0")) {
      throw new AgentError("INVALID_WORKSPACE_PATH", "A local folder path is required");
    }
    let real: string;
    try {
      real = await fs.promises.realpath(path.resolve(folderPath));
      const st = await fs.promises.stat(real);
      if (!st.isDirectory())
        throw new AgentError("NOT_A_DIRECTORY", "Workspace path is not a directory");
    } catch (err) {
      if (err instanceof AgentError) throw err;
      throw new AgentError(
        "WORKSPACE_PATH_UNAVAILABLE",
        "Folder does not exist or cannot be accessed",
      );
    }
    const existing = [...this.workspaces.values()].find((w) => w.canonicalLocalPath === real);
    if (existing) {
      if (!existing.enabled) {
        existing.enabled = true;
        existing.lastSeenAt = this.clock().toISOString();
        this.persist();
      }
      return existing;
    }
    const name = (displayName?.trim() || path.basename(real) || "workspace").slice(0, 120);
    const workspace: AgentWorkspace = {
      id: crypto.randomUUID(),
      displayName: name,
      canonicalLocalPath: real,
      createdAt: this.clock().toISOString(),
      lastSeenAt: null,
      enabled: true,
      tasks: cloneDefaultTasks(),
    };
    this.workspaces.set(workspace.id, workspace);
    this.persist();
    return workspace;
  }

  unregister(id: string): boolean {
    const removed = this.workspaces.delete(id);
    if (removed) this.persist();
    return removed;
  }

  touch(id: string): void {
    const ws = this.workspaces.get(id);
    if (!ws) return;
    ws.lastSeenAt = this.clock().toISOString();
    this.persist();
  }

  publicInfo(ws: AgentWorkspace): Record<string, unknown> {
    return {
      workspaceId: ws.id,
      displayName: ws.displayName,
      pathLabel: ws.canonicalLocalPath,
      createdAt: ws.createdAt,
      lastSeenAt: ws.lastSeenAt,
      enabled: ws.enabled,
      tasks: ws.tasks.map((t) => ({
        taskId: t.id,
        label: t.label,
        command: t.command,
        args: t.args,
        allowExtraArgs: t.allowExtraArgs === true,
        mayModifyFiles: t.mayModifyFiles,
        timeoutMs: t.timeoutMs,
        expectedSideEffects: t.expectedSideEffects,
      })),
    };
  }
}
