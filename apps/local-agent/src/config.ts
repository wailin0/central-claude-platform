import os from "node:os";
import path from "node:path";
import { DEFAULT_EXCLUSIONS } from "@ccp/validation";
import type { LogLevel } from "@ccp/logging";
import type { Platform } from "@ccp/shared-types";

export const AGENT_VERSION = "0.1.0";

export type AgentLimits = {
  maxReadBytes: number;
  maxSearchFileBytes: number;
  maxSearchResults: number;
  maxSearchFiles: number;
  searchTimeoutMs: number;
  maxDiffBytes: number;
  maxListFiles: number;
  maxListDepth: number;
  proposalTtlMs: number;
  approvalTimeoutMs: number;
  maxTaskOutputBytes: number;
  operationTimeoutMs: number;
  gitTimeoutMs: number;
};

export type AgentIpcConfig = {
  host: string;
  port: number;
};

export type AgentReconnectConfig = {
  baseMs: number;
  maxMs: number;
  jitterRatio: number;
};

export type AgentConfig = {
  homeDir: string;
  platform: Platform;
  agentVersion: string;
  serverUrl: string | null;
  deviceId: string | null;
  deviceName: string;
  ownerToken?: never;
  ipc: AgentIpcConfig;
  limits: AgentLimits;
  exclusions: string[];
  credentialStore: "auto" | "file" | "keychain" | "dpapi";
  reconnect: AgentReconnectConfig;
  logLevel: LogLevel;
  autoConnect: boolean;
  allowInsecureHttp: boolean;
  /** Optional override used only in tests/dev to trust self-signed TLS. */
  tlsInsecure?: boolean;
};

export type AgentConfigOverrides = Partial<
  Omit<AgentConfig, "limits" | "ipc" | "reconnect" | "exclusions">
> & {
  limits?: Partial<AgentLimits>;
  ipc?: Partial<AgentIpcConfig>;
  reconnect?: Partial<AgentReconnectConfig>;
  exclusions?: string[];
};

function intEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return n;
}

function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

export function defaultAgentHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CCP_AGENT_HOME) return path.resolve(env.CCP_AGENT_HOME);
  const home = os.homedir();
  return path.join(home, ".central-claude-agent");
}

export function loadAgentConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: AgentConfigOverrides = {},
): AgentConfig {
  const platform: Platform = process.platform === "win32" ? "windows" : "macos";
  const homeDir = path.resolve(overrides.homeDir ?? defaultAgentHome(env));

  const exclusions =
    overrides.exclusions ??
    (env.CCP_AGENT_EXCLUSIONS
      ? env.CCP_AGENT_EXCLUSIONS.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [...DEFAULT_EXCLUSIONS]);

  const credentialStore =
    overrides.credentialStore ??
    (env.CCP_CREDENTIAL_STORE as AgentConfig["credentialStore"] | undefined) ??
    "auto";
  if (!["auto", "file", "keychain", "dpapi"].includes(credentialStore)) {
    throw new Error(`Invalid CCP_CREDENTIAL_STORE: ${credentialStore}`);
  }

  const logLevel = (overrides.logLevel ??
    (env.CCP_AGENT_LOG_LEVEL as LogLevel | undefined) ??
    "info") as LogLevel;
  if (!["debug", "info", "warn", "error"].includes(logLevel)) {
    throw new Error(`Invalid log level: ${logLevel}`);
  }

  return {
    homeDir,
    platform,
    agentVersion: overrides.agentVersion ?? AGENT_VERSION,
    serverUrl: overrides.serverUrl ?? null,
    deviceId: overrides.deviceId ?? null,
    deviceName: overrides.deviceName ?? os.hostname(),
    ipc: {
      host: overrides.ipc?.host ?? "127.0.0.1",
      port: overrides.ipc?.port ?? intEnv(env, "CCP_AGENT_IPC_PORT", 43110, 0, 65535),
    },
    limits: {
      maxReadBytes:
        overrides.limits?.maxReadBytes ?? intEnv(env, "CCP_AGENT_MAX_READ_BYTES", 1024 * 1024, 1),
      maxSearchFileBytes:
        overrides.limits?.maxSearchFileBytes ??
        intEnv(env, "CCP_AGENT_MAX_SEARCH_FILE_BYTES", 256 * 1024, 1),
      maxSearchResults: overrides.limits?.maxSearchResults ?? 200,
      maxSearchFiles: overrides.limits?.maxSearchFiles ?? 5000,
      searchTimeoutMs:
        overrides.limits?.searchTimeoutMs ?? intEnv(env, "CCP_AGENT_SEARCH_TIMEOUT_MS", 5000, 10),
      maxDiffBytes: overrides.limits?.maxDiffBytes ?? 256 * 1024,
      maxListFiles: overrides.limits?.maxListFiles ?? 500,
      maxListDepth: overrides.limits?.maxListDepth ?? 3,
      proposalTtlMs: overrides.limits?.proposalTtlMs ?? 30 * 60 * 1000,
      approvalTimeoutMs:
        overrides.limits?.approvalTimeoutMs ??
        intEnv(env, "CCP_AGENT_APPROVAL_TIMEOUT_MS", 300_000, 50),
      maxTaskOutputBytes: overrides.limits?.maxTaskOutputBytes ?? 256 * 1024,
      operationTimeoutMs: overrides.limits?.operationTimeoutMs ?? 10 * 60 * 1000,
      gitTimeoutMs: overrides.limits?.gitTimeoutMs ?? 10_000,
    },
    exclusions,
    credentialStore,
    reconnect: {
      baseMs: overrides.reconnect?.baseMs ?? intEnv(env, "CCP_AGENT_RECONNECT_BASE_MS", 500, 10),
      maxMs: overrides.reconnect?.maxMs ?? intEnv(env, "CCP_AGENT_RECONNECT_MAX_MS", 30_000, 10),
      jitterRatio: overrides.reconnect?.jitterRatio ?? 0.2,
    },
    logLevel,
    autoConnect: overrides.autoConnect ?? boolEnv(env, "CCP_AGENT_AUTO_CONNECT", true),
    allowInsecureHttp:
      overrides.allowInsecureHttp ?? boolEnv(env, "CCP_ALLOW_INSECURE_HTTP", false),
    tlsInsecure: overrides.tlsInsecure ?? boolEnv(env, "CCP_AGENT_TLS_INSECURE", false),
  };
}

/** Validate and normalise the VPS base URL. TLS is required except for loopback dev URLs. */
export function normalizeServerUrl(input: string, allowInsecureHttp = false): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Invalid VPS URL");
  }
  if (url.username || url.password) throw new Error("VPS URL must not contain credentials");
  if (url.protocol === "https:") {
    // ok
  } else if (url.protocol === "http:") {
    const host = url.hostname;
    const loopback =
      host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (!loopback && !allowInsecureHttp) {
      throw new Error(
        "VPS URL must use https:// (http:// is only allowed for loopback development)",
      );
    }
  } else {
    throw new Error("VPS URL must use https://");
  }
  if (url.search || url.hash)
    throw new Error("VPS URL must not contain a query string or fragment");
  const cleanPath = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${cleanPath}`;
}

export function websocketUrlFor(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws`;
  return url.toString();
}
