import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import picomatch from "picomatch";
import {
  createExclusionMatcher,
  resolveWorkspacePath,
  type ExclusionMatcher,
} from "@ccp/validation";
import type { AgentLimits } from "./config.js";
import { AgentError } from "./errors.js";
import type { AgentWorkspace } from "./workspace.js";

export type FsPolicy = {
  limits: AgentLimits;
  exclusions: ExclusionMatcher;
};

export function buildFsPolicy(limits: AgentLimits, exclusionPatterns: string[]): FsPolicy {
  return { limits, exclusions: createExclusionMatcher(exclusionPatterns) };
}

export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AgentError("CANCELLED", "Operation was cancelled");
  }
}

/**
 * Resolve the canonical workspace root at operation time. The registered
 * canonical path must still exist, be a directory, and not have been replaced
 * by a symlink pointing elsewhere.
 */
export async function resolveWorkspaceRoot(workspace: AgentWorkspace): Promise<string> {
  if (!workspace.enabled) {
    throw new AgentError("WORKSPACE_DISABLED", "Workspace is disabled");
  }
  let real: string;
  try {
    real = await fs.promises.realpath(workspace.canonicalLocalPath);
    const st = await fs.promises.stat(real);
    if (!st.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new AgentError(
      "WORKSPACE_UNAVAILABLE",
      "Workspace folder is no longer available on this computer",
    );
  }
  if (!samePath(real, workspace.canonicalLocalPath)) {
    throw new AgentError(
      "WORKSPACE_CHANGED",
      "Workspace root changed since registration (for example replaced by a symlink). Re-register the workspace.",
    );
  }
  return real;
}

export type FileEntry = { path: string; type: "file" | "directory" };

export async function listWorkspaceFiles(
  workspace: AgentWorkspace,
  args: { path?: string; maxDepth?: number; maxResults?: number },
  policy: FsPolicy,
  signal?: AbortSignal,
): Promise<{ workspaceId: string; path: string; entries: FileEntry[]; truncated: boolean }> {
  throwIfAborted(signal);
  const root = await resolveWorkspaceRoot(workspace);
  const maxDepth = Math.max(
    1,
    Math.min(args.maxDepth ?? Math.min(3, policy.limits.maxListDepth), 8),
  );
  const maxResults = Math.max(1, Math.min(args.maxResults ?? policy.limits.maxListFiles, 2000));
  const startRel = args.path ?? ".";
  const startResolved = await resolveWorkspacePath(root, startRel, {
    exclusions: policy.exclusions,
    mustExist: true,
    directory: true,
  });
  const baseRel = startResolved.relative === "." ? "" : startResolved.relative;

  const entries: FileEntry[] = [];
  let truncated = false;
  let visited = 0;

  async function visit(absDir: string, relDir: string, depth: number): Promise<void> {
    throwIfAborted(signal);
    if (entries.length >= maxResults) {
      truncated = true;
      return;
    }
    if (++visited > 2000) {
      truncated = true;
      return;
    }
    let dirents;
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (depth === 0) {
        throw new AgentError("READ_FAILED", `Could not list directory: ${(err as Error).message}`);
      }
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (entries.length >= maxResults) {
        truncated = true;
        return;
      }
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue; // never follow symlinks during listing
      if (d.isDirectory()) {
        if (d.name === ".git") continue;
        if (policy.exclusions.isExcludedDirectory(rel)) continue;
        entries.push({ path: rel, type: "directory" });
        if (depth + 1 < maxDepth) {
          await visit(path.join(absDir, d.name), rel, depth + 1);
        }
      } else if (d.isFile()) {
        if (policy.exclusions.isExcluded(rel)) continue;
        entries.push({ path: rel, type: "file" });
      }
      // sockets, FIFOs, devices are skipped
    }
  }

  await visit(startResolved.absolute, baseRel, 0);
  workspace.lastSeenAt = new Date().toISOString();
  return {
    workspaceId: workspace.id,
    path: startResolved.relative,
    entries,
    truncated,
  };
}

export type ReadFileResult = {
  workspaceId: string;
  path: string;
  content: string;
  size: number;
  sha256: string;
  modifiedAt: string;
};

export async function readWorkspaceFile(
  workspace: AgentWorkspace,
  relativePath: string,
  policy: FsPolicy,
  signal?: AbortSignal,
): Promise<ReadFileResult> {
  throwIfAborted(signal);
  const root = await resolveWorkspaceRoot(workspace);
  const resolved = await resolveWorkspacePath(root, relativePath, {
    exclusions: policy.exclusions,
    mustExist: true,
    regularFile: true,
  });
  const st = await fs.promises.stat(resolved.absolute);
  if (st.size > policy.limits.maxReadBytes) {
    throw new AgentError(
      "FILE_TOO_LARGE",
      `File is ${st.size} bytes; the read limit is ${policy.limits.maxReadBytes} bytes`,
      { size: st.size, limit: policy.limits.maxReadBytes },
    );
  }
  const buf = await fs.promises.readFile(resolved.absolute);
  if (buf.byteLength > policy.limits.maxReadBytes) {
    throw new AgentError("FILE_TOO_LARGE", "File exceeds the read limit");
  }
  if (buf.subarray(0, Math.min(8000, buf.byteLength)).includes(0)) {
    throw new AgentError("BINARY_FILE", "Binary files are not supported");
  }
  return {
    workspaceId: workspace.id,
    path: resolved.relative,
    content: buf.toString("utf8"),
    size: buf.byteLength,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    modifiedAt: st.mtime.toISOString(),
  };
}

export type SearchMatch = {
  path: string;
  line: number;
  snippet: string;
};

export type SearchResult = {
  workspaceId: string;
  query: string;
  matches: SearchMatch[];
  filesScanned: number;
  truncated: boolean;
};

export async function searchWorkspaceFiles(
  workspace: AgentWorkspace,
  args: { query: string; regex?: boolean; include?: string; exclude?: string; maxResults?: number },
  policy: FsPolicy,
  signal?: AbortSignal,
): Promise<SearchResult> {
  throwIfAborted(signal);
  const root = await resolveWorkspaceRoot(workspace);

  let matcher: (line: string) => boolean;
  if (args.regex) {
    let re: RegExp;
    try {
      re = new RegExp(args.query, "i");
    } catch (err) {
      throw new AgentError(
        "INVALID_SEARCH_PATTERN",
        `Invalid regular expression: ${(err as Error).message}`,
      );
    }
    matcher = (line) => re.test(line);
  } else {
    const needle = args.query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }

  const compileGlob = (
    pattern: string | undefined,
    label: string,
  ): ((p: string) => boolean) | null => {
    if (!pattern) return null;
    try {
      const m = picomatch(pattern, { dot: true });
      return (p) => m(p);
    } catch (err) {
      throw new AgentError(
        "INVALID_SEARCH_FILTER",
        `Invalid ${label} pattern: ${(err as Error).message}`,
      );
    }
  };
  const includeMatch = compileGlob(args.include, "include");
  const excludeMatch = compileGlob(args.exclude, "exclude");

  const maxResults = Math.max(1, Math.min(args.maxResults ?? 200, policy.limits.maxSearchResults));
  const deadline = Date.now() + policy.limits.searchTimeoutMs;
  const matches: SearchMatch[] = [];
  let filesScanned = 0;
  let truncated = false;
  let timedOut = false;

  async function scanFile(abs: string, rel: string): Promise<void> {
    let st;
    try {
      st = await fs.promises.lstat(abs);
    } catch {
      return;
    }
    if (!st.isFile() || st.isSymbolicLink()) return;
    if (st.size > policy.limits.maxSearchFileBytes) return;
    if (excludeMatch?.(rel)) return;
    if (includeMatch && !includeMatch(rel)) return;
    if (++filesScanned > policy.limits.maxSearchFiles) {
      truncated = true;
      return;
    }
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(abs);
    } catch {
      return;
    }
    if (buf.subarray(0, Math.min(8000, buf.byteLength)).includes(0)) return;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      throwIfAborted(signal);
      if (Date.now() > deadline) {
        timedOut = true;
        truncated = true;
        return;
      }
      const line = lines[i]!;
      if (line.length > 20_000) {
        // Avoid pathological single-line files dominating the search.
        if (!matcher(line.slice(0, 20_000))) continue;
      } else if (!matcher(line)) {
        continue;
      }
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      matches.push({ path: rel, line: i + 1, snippet: line.trim().slice(0, 300) });
    }
  }

  async function walk(absDir: string, relDir: string): Promise<void> {
    throwIfAborted(signal);
    if (truncated || timedOut) return;
    if (Date.now() > deadline) {
      timedOut = true;
      truncated = true;
      return;
    }
    let dirents;
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (truncated || timedOut) return;
      throwIfAborted(signal);
      if (Date.now() > deadline) {
        timedOut = true;
        truncated = true;
        return;
      }
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      const abs = path.join(absDir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (d.name === ".git") continue;
        if (policy.exclusions.isExcludedDirectory(rel)) continue;
        await walk(abs, rel);
      } else if (d.isFile()) {
        if (policy.exclusions.isExcluded(rel)) continue;
        await scanFile(abs, rel);
      }
    }
  }

  await walk(root, "");

  if (timedOut) {
    throw new AgentError(
      "SEARCH_TIMEOUT",
      `Search exceeded the ${policy.limits.searchTimeoutMs} ms time limit`,
      { partialMatches: matches.length },
    );
  }

  workspace.lastSeenAt = new Date().toISOString();
  return { workspaceId: workspace.id, query: args.query, matches, filesScanned, truncated };
}
