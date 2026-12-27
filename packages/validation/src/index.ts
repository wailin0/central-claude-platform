import { promises as fs } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";

/** Sensitive paths excluded from file operations unless the owner changes configuration. */
export const DEFAULT_EXCLUSIONS: readonly string[] = [
  ".env",
  ".env.*",
  "**/id_rsa",
  "**/*.pem",
  "**/*.key",
  "**/.ssh/**",
  "**/secrets/**",
  "**/credentials*",
  "**/token*",
  "**/node_modules/**",
  "**/.git/objects/**",
  "**/vendor/**",
  "**/dist/**",
  "**/build/**",
];

export type PathErrorCode =
  | "INVALID_PATH"
  | "ABSOLUTE_PATH"
  | "PATH_TRAVERSAL"
  | "PATH_ESCAPE"
  | "SYMLINK_ESCAPE"
  | "EXCLUDED_PATH"
  | "NOT_FOUND"
  | "NOT_A_FILE"
  | "NOT_A_DIRECTORY"
  | "SPECIAL_FILE";

export class PathSecurityError extends Error {
  constructor(
    public readonly code: PathErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PathSecurityError";
  }
}

export type ExclusionMatcher = {
  patterns: readonly string[];
  isExcluded(relativePath: string): boolean;
  /** True when a directory should be pruned from traversal. */
  isExcludedDirectory(relativePath: string): boolean;
};

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function createExclusionMatcher(
  patterns: readonly string[] = DEFAULT_EXCLUSIONS,
): ExclusionMatcher {
  const matchers = patterns.map((p) =>
    picomatch(p, { dot: true, nocase: process.platform === "win32", basename: !p.includes("/") }),
  );
  const matches = (value: string): boolean => matchers.some((m) => m(value));
  return {
    patterns,
    isExcluded(relativePath: string): boolean {
      const rel = toPosix(relativePath);
      if (!rel) return false;
      return matches(rel);
    },
    isExcludedDirectory(relativePath: string): boolean {
      const rel = toPosix(relativePath);
      if (!rel) return false;
      return matches(rel) || matches(`${rel}/`) || matches(`${rel}/__probe__`);
    },
  };
}

/**
 * Validate and normalise a client-supplied relative path.
 * Rejects absolute paths, drive letters, UNC paths, NUL bytes, and `..` segments.
 */
export function assertSafeRelativePath(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new PathSecurityError("INVALID_PATH", "Path is required");
  }
  if (input.length > 4096) {
    throw new PathSecurityError("INVALID_PATH", "Path is too long");
  }
  if (input.includes("\0")) {
    throw new PathSecurityError("INVALID_PATH", "Path contains a NUL byte");
  }
  if (input.startsWith("/") || input.startsWith("\\")) {
    throw new PathSecurityError("ABSOLUTE_PATH", "Absolute paths are not allowed");
  }
  if (/^[A-Za-z]:/.test(input)) {
    throw new PathSecurityError("ABSOLUTE_PATH", "Drive-qualified paths are not allowed");
  }
  if (input.startsWith("~")) {
    throw new PathSecurityError("ABSOLUTE_PATH", "Home-relative paths are not allowed");
  }
  if (input.includes("\\")) {
    // Backslashes are treated as separators on every platform so they cannot
    // smuggle `..` past validation on POSIX.
    if (input.split("\\").some((s) => s === "..")) {
      throw new PathSecurityError("PATH_TRAVERSAL", "Path traversal is not allowed");
    }
  }
  const segments = input.split(/[\\/]+/);
  const normalised: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new PathSecurityError("PATH_TRAVERSAL", "Path traversal is not allowed");
    }
    // Windows drive-relative or alternate data stream syntax.
    if (/^[A-Za-z]:/.test(seg)) {
      throw new PathSecurityError("ABSOLUTE_PATH", "Drive-qualified paths are not allowed");
    }
    normalised.push(seg);
  }
  if (normalised.length === 0) return ".";
  return normalised.join("/");
}

/** True when `target` is equal to or inside `root` (both should be absolute). */
export function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export type ResolvedWorkspacePath = {
  /** Canonical path to operate on (realpath when it exists, else the lexical path). */
  absolute: string;
  /** Path relative to the real workspace root, POSIX separators. */
  relative: string;
  exists: boolean;
};

export type ResolveOptions = {
  exclusions?: ExclusionMatcher;
  /** When true, missing paths are an error. Defaults to false. */
  mustExist?: boolean;
  /** When true, reject anything that is not a regular file. */
  regularFile?: boolean;
  /** When true, reject anything that is not a directory (root itself allowed for "."). */
  directory?: boolean;
};

async function nearestExistingAncestor(
  candidate: string,
  rootReal: string,
): Promise<{ real: string; original: string }> {
  let current = candidate;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return { real, original: current };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) {
        throw new PathSecurityError("PATH_ESCAPE", "Path does not resolve inside the workspace");
      }
      current = parent;
      if (!isPathInside(rootReal, current)) {
        throw new PathSecurityError("PATH_ESCAPE", "Path does not resolve inside the workspace");
      }
    }
  }
}

/**
 * Resolve a workspace-relative path safely.
 *
 * Security properties:
 * - rejects absolute paths, drive paths, and any `..` segment;
 * - verifies lexical containment inside the canonical workspace root;
 * - resolves symlinks and verifies the final real target is inside the root;
 * - verifies the nearest existing ancestor of a not-yet-existing target is inside the root;
 * - rejects special files (sockets, devices, FIFOs) for file operations;
 * - rejects excluded paths.
 */
export async function resolveWorkspacePath(
  rootReal: string,
  relativeInput: string,
  options: ResolveOptions = {},
): Promise<ResolvedWorkspacePath> {
  const exclusions = options.exclusions ?? createExclusionMatcher();
  const rel = assertSafeRelativePath(relativeInput);

  if (rel !== "." && exclusions.isExcluded(rel)) {
    throw new PathSecurityError("EXCLUDED_PATH", `Path is excluded by policy: ${rel}`);
  }

  const segments = rel === "." ? [] : rel.split("/");
  const candidate = path.resolve(rootReal, ...segments);
  if (!isPathInside(rootReal, candidate)) {
    throw new PathSecurityError("PATH_ESCAPE", "Path resolves outside the workspace");
  }

  let lst: import("node:fs").Stats | null = null;
  try {
    lst = await fs.lstat(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }

  if (lst) {
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // Dangling symlink: treat as escape because the target cannot be verified.
        throw new PathSecurityError("SYMLINK_ESCAPE", "Dangling symlink is not allowed");
      }
      if (code === "ELOOP") {
        throw new PathSecurityError("SYMLINK_ESCAPE", "Symlink loop is not allowed");
      }
      throw err;
    }
    if (!isPathInside(rootReal, real)) {
      throw new PathSecurityError(
        "SYMLINK_ESCAPE",
        "Symlink target resolves outside the workspace",
      );
    }
    const resolvedRel = toPosix(path.relative(rootReal, real));
    if (resolvedRel && exclusions.isExcluded(resolvedRel)) {
      throw new PathSecurityError("EXCLUDED_PATH", `Path is excluded by policy: ${resolvedRel}`);
    }
    const st = await fs.stat(real);
    if (options.regularFile && !st.isFile()) {
      throw new PathSecurityError("NOT_A_FILE", "Path is not a regular file");
    }
    if (options.directory && !st.isDirectory()) {
      throw new PathSecurityError("NOT_A_DIRECTORY", "Path is not a directory");
    }
    if (!st.isFile() && !st.isDirectory()) {
      // Allow opening special files? No: reject devices, sockets, FIFOs.
      throw new PathSecurityError("SPECIAL_FILE", "Special files are not supported");
    }
    return { absolute: real, relative: resolvedRel || ".", exists: true };
  }

  if (options.mustExist) {
    throw new PathSecurityError("NOT_FOUND", `Path does not exist: ${rel}`);
  }

  // Target does not exist. Ensure the nearest existing ancestor is inside the root
  // (guards against a symlinked parent directory escaping the workspace).
  const ancestor = await nearestExistingAncestor(path.dirname(candidate), rootReal);
  if (!isPathInside(rootReal, ancestor.real)) {
    throw new PathSecurityError(
      "SYMLINK_ESCAPE",
      "Parent directory resolves outside the workspace",
    );
  }
  // Keep any not-yet-existing intermediate directories in the relative suffix.
  const suffix = path.relative(ancestor.original, candidate);
  const projected = path.resolve(ancestor.real, suffix);
  if (!isPathInside(rootReal, projected)) {
    throw new PathSecurityError("PATH_ESCAPE", "Path resolves outside the workspace");
  }
  const relProjected = toPosix(path.relative(rootReal, projected));
  if (relProjected && exclusions.isExcluded(relProjected)) {
    throw new PathSecurityError("EXCLUDED_PATH", `Path is excluded by policy: ${relProjected}`);
  }
  return { absolute: projected, relative: relProjected, exists: false };
}
