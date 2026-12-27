import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_EXCLUSIONS,
  PathSecurityError,
  assertSafeRelativePath,
  createExclusionMatcher,
  isPathInside,
  resolveWorkspacePath,
} from "../src/index.js";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccp-validation-"));
  root = path.join(tmp, "workspace");
  outside = path.join(tmp, "outside");
  await fs.promises.mkdir(path.join(root, "src"), { recursive: true });
  await fs.promises.mkdir(outside, { recursive: true });
  root = await fs.promises.realpath(root);
  await fs.promises.writeFile(path.join(root, "src", "a.txt"), "inside\n");
  await fs.promises.writeFile(path.join(outside, "secret.txt"), "top secret\n");
  await fs.promises.writeFile(path.join(root, ".env"), "SECRET=1\n");
  await fs.promises.writeFile(path.join(root, "server.pem"), "KEY\n");
  await fs.promises.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
  await fs.promises.symlink(outside, path.join(root, "escape-dir"));
  await fs.promises.symlink(path.join(root, "src", "a.txt"), path.join(root, "alias.txt"));
  await fs.promises.symlink(path.join(tmp, "missing-target.txt"), path.join(root, "dangling.txt"));
});

afterEach(async () => {
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(PathSecurityError);
  await promise.catch((err: PathSecurityError) => {
    expect(err.code).toBe(code);
  });
}

describe("assertSafeRelativePath", () => {
  it("normalises safe relative paths", () => {
    expect(assertSafeRelativePath("src/a.txt")).toBe("src/a.txt");
    expect(assertSafeRelativePath("./src//a.txt")).toBe("src/a.txt");
    expect(assertSafeRelativePath(".")).toBe(".");
    expect(assertSafeRelativePath("src\\a.txt")).toBe("src/a.txt");
  });

  it("rejects absolute paths, drive paths, home paths, NUL bytes and traversal", () => {
    const cases: Array<[string, string]> = [
      ["/etc/passwd", "ABSOLUTE_PATH"],
      ["\\\\server\\share\\file", "ABSOLUTE_PATH"],
      ["C:\\Windows\\win.ini", "ABSOLUTE_PATH"],
      ["c:relative", "ABSOLUTE_PATH"],
      ["~/secret", "ABSOLUTE_PATH"],
      ["../outside.txt", "PATH_TRAVERSAL"],
      ["src/../../outside.txt", "PATH_TRAVERSAL"],
      ["src\\..\\outside.txt", "PATH_TRAVERSAL"],
      ["a\0b", "INVALID_PATH"],
      ["", "INVALID_PATH"],
    ];
    for (const [input, code] of cases) {
      let caught: unknown;
      try {
        assertSafeRelativePath(input);
      } catch (err) {
        caught = err;
      }
      expect(caught, `input ${JSON.stringify(input)}`).toBeInstanceOf(PathSecurityError);
      expect((caught as PathSecurityError).code, `input ${JSON.stringify(input)}`).toBe(code);
    }
  });
});

describe("isPathInside", () => {
  it("checks containment textually", () => {
    expect(isPathInside("/a/b", "/a/b")).toBe(true);
    expect(isPathInside("/a/b", "/a/b/c")).toBe(true);
    expect(isPathInside("/a/b", "/a/bc")).toBe(false);
    expect(isPathInside("/a/b", "/a")).toBe(false);
  });
});

describe("exclusions", () => {
  it("matches default sensitive files at any depth", () => {
    const m = createExclusionMatcher(DEFAULT_EXCLUSIONS);
    for (const p of [
      ".env",
      "packages/app/.env",
      ".env.local",
      "config/.env.production",
      "id_rsa",
      "keys/server.key",
      "certs/site.pem",
      "home/.ssh/config",
      "app/secrets/db.json",
      "credentials.json",
      "api/token.json",
      "node_modules/pkg/index.js",
      "vendor/lib/a.go",
      "dist/bundle.js",
      "build/out.o",
    ]) {
      expect(m.isExcluded(p), p).toBe(true);
    }
    for (const p of [
      "src/a.txt",
      "README.md",
      "src/environment.ts",
      "src/atoken.ts",
      "src/a.pem.ts",
    ]) {
      expect(m.isExcluded(p), p).toBe(false);
    }
  });

  it("prunes excluded directories", () => {
    const m = createExclusionMatcher(DEFAULT_EXCLUSIONS);
    expect(m.isExcludedDirectory("node_modules")).toBe(true);
    expect(m.isExcludedDirectory("packages/x/node_modules")).toBe(true);
    expect(m.isExcludedDirectory("src")).toBe(false);
    expect(m.isExcludedDirectory("src/secrets")).toBe(true);
  });

  it("supports custom owner-configured patterns", () => {
    const m = createExclusionMatcher(["**/*.log", "generated/**"]);
    expect(m.isExcluded("logs/app.log")).toBe(true);
    expect(m.isExcluded("generated/a/b.ts")).toBe(true);
    expect(m.isExcludedDirectory("generated")).toBe(true);
    expect(m.isExcluded("src/app.ts")).toBe(false);
  });
});

describe("resolveWorkspacePath", () => {
  it("resolves files and directories inside the workspace, following safe symlinks", async () => {
    const file = await resolveWorkspacePath(root, "src/a.txt", {
      mustExist: true,
      regularFile: true,
    });
    expect(file.relative).toBe("src/a.txt");
    expect(file.absolute).toBe(path.join(root, "src", "a.txt"));
    expect(file.exists).toBe(true);

    const alias = await resolveWorkspacePath(root, "alias.txt", {
      mustExist: true,
      regularFile: true,
    });
    expect(alias.relative).toBe("src/a.txt");

    const dir = await resolveWorkspacePath(root, "src", { mustExist: true, directory: true });
    expect(dir.relative).toBe("src");
    const dot = await resolveWorkspacePath(root, ".", { mustExist: true, directory: true });
    expect(dot.relative).toBe(".");
  });

  it("rejects traversal and absolute paths", async () => {
    await expectCode(resolveWorkspacePath(root, "../outside/secret.txt"), "PATH_TRAVERSAL");
    await expectCode(resolveWorkspacePath(root, "src/../../outside/secret.txt"), "PATH_TRAVERSAL");
    await expectCode(resolveWorkspacePath(root, path.join(outside, "secret.txt")), "ABSOLUTE_PATH");
    await expectCode(resolveWorkspacePath(root, "C:\\Windows\\win.ini"), "ABSOLUTE_PATH");
  });

  it("rejects symlink escape for files, directories and non-existent targets", async () => {
    await expectCode(
      resolveWorkspacePath(root, "escape.txt", { mustExist: true }),
      "SYMLINK_ESCAPE",
    );
    await expectCode(
      resolveWorkspacePath(root, "escape-dir/secret.txt", { mustExist: true }),
      "SYMLINK_ESCAPE",
    );
    await expectCode(resolveWorkspacePath(root, "escape-dir/new-file.txt"), "SYMLINK_ESCAPE");
    await expectCode(
      resolveWorkspacePath(root, "dangling.txt", { mustExist: true }),
      "SYMLINK_ESCAPE",
    );
  });

  it("rejects excluded files and traversing excluded directories", async () => {
    await expectCode(resolveWorkspacePath(root, ".env", { mustExist: true }), "EXCLUDED_PATH");
    await expectCode(
      resolveWorkspacePath(root, "server.pem", { mustExist: true }),
      "EXCLUDED_PATH",
    );
    await fs.promises.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await fs.promises.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "x");
    await expectCode(
      resolveWorkspacePath(root, "node_modules/pkg/index.js", { mustExist: true }),
      "EXCLUDED_PATH",
    );
  });

  it("enforces existence and file type requirements", async () => {
    await expectCode(resolveWorkspacePath(root, "missing.txt", { mustExist: true }), "NOT_FOUND");
    await expectCode(
      resolveWorkspacePath(root, "src", { mustExist: true, regularFile: true }),
      "NOT_A_FILE",
    );
    await expectCode(
      resolveWorkspacePath(root, "src/a.txt", { mustExist: true, directory: true }),
      "NOT_A_DIRECTORY",
    );
  });

  it("rejects special files such as FIFOs", async () => {
    if (process.platform === "win32") return;
    const fifo = path.join(root, "pipe.fifo");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // mkfifo unavailable; nothing to assert on this host
    }
    await expectCode(resolveWorkspacePath(root, "pipe.fifo", { mustExist: true }), "SPECIAL_FILE");
  });

  it("resolves not-yet-existing targets whose parent stays inside", async () => {
    const target = await resolveWorkspacePath(root, "src/new-dir/new-file.txt");
    expect(target.exists).toBe(false);
    expect(target.relative).toBe("src/new-dir/new-file.txt");
  });
});
