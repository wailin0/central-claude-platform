import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentConfig } from "./config.js";

export interface CredentialStore {
  readonly kind: string;
  get(deviceId: string): Promise<string | null>;
  set(deviceId: string, credential: string): Promise<void>;
  delete(deviceId: string): Promise<void>;
}

function safeDeviceFileName(deviceId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(deviceId)) throw new Error("Invalid device id");
  return deviceId;
}

/** File-backed credential store with owner-only permissions. Used for dev/tests and as non-OS fallback. */
export class FileCredentialStore implements CredentialStore {
  readonly kind = "file";
  constructor(private readonly dir: string) {}

  private fileFor(deviceId: string): string {
    return path.join(this.dir, `${safeDeviceFileName(deviceId)}.credential`);
  }

  async get(deviceId: string): Promise<string | null> {
    try {
      const value = fs.readFileSync(this.fileFor(deviceId), "utf8").trim();
      return value.length > 0 ? value : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async set(deviceId: string, credential: string): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.fileFor(deviceId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, credential, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
    if (process.platform !== "win32") fs.chmodSync(target, 0o600);
  }

  async delete(deviceId: string): Promise<void> {
    try {
      fs.unlinkSync(this.fileFor(deviceId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out`));
    }, opts.timeoutMs ?? 15_000);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

const KEYCHAIN_SERVICE = "central-claude-platform";

/**
 * macOS Keychain store. The credential is piped over stdin to `security -w`
 * (prompted mode) so it never appears in process arguments.
 */
export class MacKeychainCredentialStore implements CredentialStore {
  readonly kind = "keychain";

  async get(deviceId: string): Promise<string | null> {
    const res = await runProcess("security", [
      "find-generic-password",
      "-a",
      deviceId,
      "-s",
      KEYCHAIN_SERVICE,
      "-w",
    ]);
    if (res.code !== 0) {
      if (res.code === 44 || /could not be found/i.test(res.stderr)) return null;
      throw new Error(`Keychain lookup failed: ${res.stderr.trim().slice(0, 200)}`);
    }
    return res.stdout.replace(/\r?\n$/, "");
  }

  async set(deviceId: string, credential: string): Promise<void> {
    // `-w` as the final argument makes `security` prompt for the password twice on stdin.
    const res = await runProcess(
      "security",
      ["add-generic-password", "-U", "-a", deviceId, "-s", KEYCHAIN_SERVICE, "-w"],
      { stdin: `${credential}\n${credential}\n` },
    );
    if (res.code !== 0) {
      throw new Error(`Keychain store failed: ${res.stderr.trim().slice(0, 200)}`);
    }
  }

  async delete(deviceId: string): Promise<void> {
    const res = await runProcess("security", [
      "delete-generic-password",
      "-a",
      deviceId,
      "-s",
      KEYCHAIN_SERVICE,
    ]);
    if (res.code !== 0 && res.code !== 44) {
      throw new Error(`Keychain delete failed: ${res.stderr.trim().slice(0, 200)}`);
    }
  }
}

const DPAPI_PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$plain = [Console]::In.ReadToEnd()",
  "$bytes = [Text.Encoding]::UTF8.GetBytes($plain)",
  "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($protected))",
].join("; ");

const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$b64 = [Console]::In.ReadToEnd()",
  "$protected = [Convert]::FromBase64String($b64)",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))",
].join("; ");

/** Windows DPAPI (CurrentUser scope) store. Ciphertext is kept in an owner-only file. */
export class WindowsDpapiCredentialStore implements CredentialStore {
  readonly kind = "dpapi";
  constructor(private readonly dir: string) {}

  private fileFor(deviceId: string): string {
    return path.join(this.dir, `${safeDeviceFileName(deviceId)}.dpapi`);
  }

  async get(deviceId: string): Promise<string | null> {
    let blob: string;
    try {
      blob = fs.readFileSync(this.fileFor(deviceId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", DPAPI_UNPROTECT_SCRIPT],
      { stdin: blob },
    );
    if (res.code !== 0) throw new Error("DPAPI unprotect failed");
    return res.stdout;
  }

  async set(deviceId: string, credential: string): Promise<void> {
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", DPAPI_PROTECT_SCRIPT],
      { stdin: credential },
    );
    if (res.code !== 0) throw new Error("DPAPI protect failed");
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.fileFor(deviceId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, res.stdout.trim(), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  async delete(deviceId: string): Promise<void> {
    try {
      fs.unlinkSync(this.fileFor(deviceId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

export function createCredentialStore(config: AgentConfig): CredentialStore {
  const dir = path.join(config.homeDir, "credentials");
  const mode = config.credentialStore;
  if (mode === "file") return new FileCredentialStore(dir);
  if (mode === "keychain") {
    if (process.platform !== "darwin")
      throw new Error("Keychain credential store is only available on macOS");
    return new MacKeychainCredentialStore();
  }
  if (mode === "dpapi") {
    if (process.platform !== "win32")
      throw new Error("DPAPI credential store is only available on Windows");
    return new WindowsDpapiCredentialStore(dir);
  }
  if (process.platform === "darwin") return new MacKeychainCredentialStore();
  if (process.platform === "win32") return new WindowsDpapiCredentialStore(dir);
  return new FileCredentialStore(dir);
}
