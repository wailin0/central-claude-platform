import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIMITS } from "@ccp/protocol";
import type { Logger, LogLevel } from "@ccp/logging";

export type ServerConfig = {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  ipcSocketPath: string;
  ownerToken: string | null;
  trustProxy: boolean;
  logLevel: LogLevel;
  heartbeatIntervalMs: number;
  missedHeartbeatThreshold: number;
  pairingTtlMs: number;
  rateLimit: {
    pairingMaxPerWindow: number;
    pairingWindowMs: number;
    /** Account login attempts (device login + admin website login) per client IP. */
    loginMaxPerWindow?: number;
    loginWindowMs?: number;
  };
  limits: {
    maxMessageBytes: number;
    defaultRequestTimeoutMs: number;
    approvalTimeoutMs: number;
    taskRunMaxMs: number;
    maxPendingPerDevice: number;
    bodyBytes: number;
  };
  retention: {
    transcriptDays: number;
    auditDays: number;
    sweepIntervalMs: number;
  };
  claude: {
    bin: string;
    mock: boolean;
    disableBuiltinTools: boolean;
    extraArgs: string[];
    mcpBridgeEntry: string;
  };
  logger?: Logger;
  clock?: () => Date;
};

function here(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

export function defaultMcpBridgeEntry(): string {
  // apps/server/src/config.ts -> apps/mcp-bridge/dist/main.js
  return path.resolve(here(), "../../mcp-bridge/dist/main.js");
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    throw new Error(`Invalid integer for ${name}: ${raw}`);
  }
  return n;
}

function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

export function loadServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  const dataDir = path.resolve(overrides.dataDir ?? env.CCP_DATA_DIR ?? ".data");
  const logLevel = (overrides.logLevel ?? env.CCP_LOG_LEVEL ?? "info") as LogLevel;
  const ownerToken = overrides.ownerToken ?? (env.CCP_OWNER_TOKEN?.trim() || null);
  const isWindows = process.platform === "win32";
  const ipcSocketPath =
    overrides.ipcSocketPath ??
    env.CCP_IPC_SOCKET ??
    (isWindows ? "\\\\.\\pipe\\central-claude-ipc" : path.join(dataDir, "gateway-ipc.sock"));

  const config: ServerConfig = {
    host: overrides.host ?? env.CCP_HOST ?? "127.0.0.1",
    port: overrides.port ?? intEnv(env, "CCP_PORT", 3000),
    dataDir,
    dbPath: overrides.dbPath ?? env.CCP_DB_PATH ?? path.join(dataDir, "metadata.sqlite"),
    ipcSocketPath,
    ownerToken,
    trustProxy: overrides.trustProxy ?? boolEnv(env, "CCP_TRUST_PROXY", false),
    logLevel,
    heartbeatIntervalMs:
      overrides.heartbeatIntervalMs ??
      intEnv(env, "CCP_HEARTBEAT_INTERVAL_MS", LIMITS.heartbeatIntervalMs, 100),
    missedHeartbeatThreshold:
      overrides.missedHeartbeatThreshold ??
      intEnv(env, "CCP_MISSED_HEARTBEAT_THRESHOLD", LIMITS.missedHeartbeatThreshold, 1),
    pairingTtlMs:
      overrides.pairingTtlMs ?? intEnv(env, "CCP_PAIRING_TTL_MS", LIMITS.pairingCodeTtlMs, 1000),
    rateLimit: {
      pairingMaxPerWindow:
        overrides.rateLimit?.pairingMaxPerWindow ?? intEnv(env, "CCP_PAIRING_RATE_LIMIT", 10, 1),
      pairingWindowMs:
        overrides.rateLimit?.pairingWindowMs ??
        intEnv(env, "CCP_PAIRING_RATE_WINDOW_MS", 300_000, 1000),
      loginMaxPerWindow:
        overrides.rateLimit?.loginMaxPerWindow ?? intEnv(env, "CCP_LOGIN_RATE_LIMIT", 10, 1),
      loginWindowMs:
        overrides.rateLimit?.loginWindowMs ??
        intEnv(env, "CCP_LOGIN_RATE_WINDOW_MS", 300_000, 1000),
    },
    limits: {
      maxMessageBytes:
        overrides.limits?.maxMessageBytes ??
        intEnv(env, "CCP_MAX_MESSAGE_BYTES", LIMITS.maxMessageBytes, 1024),
      defaultRequestTimeoutMs:
        overrides.limits?.defaultRequestTimeoutMs ??
        intEnv(env, "CCP_REQUEST_TIMEOUT_MS", LIMITS.defaultRequestTimeoutMs, 100),
      approvalTimeoutMs:
        overrides.limits?.approvalTimeoutMs ??
        intEnv(env, "CCP_APPROVAL_TIMEOUT_MS", 300_000, 1000),
      taskRunMaxMs:
        overrides.limits?.taskRunMaxMs ?? intEnv(env, "CCP_TASK_RUN_MAX_MS", 310_000, 1000),
      maxPendingPerDevice:
        overrides.limits?.maxPendingPerDevice ??
        intEnv(env, "CCP_MAX_PENDING_PER_DEVICE", LIMITS.maxPendingRequestsPerDevice, 1),
      bodyBytes:
        overrides.limits?.bodyBytes ?? intEnv(env, "CCP_MAX_BODY_BYTES", 2 * 1024 * 1024, 1024),
    },
    retention: {
      transcriptDays:
        overrides.retention?.transcriptDays ?? intEnv(env, "CCP_TRANSCRIPT_RETENTION_DAYS", 30, 0),
      auditDays: overrides.retention?.auditDays ?? intEnv(env, "CCP_AUDIT_RETENTION_DAYS", 90, 0),
      sweepIntervalMs:
        overrides.retention?.sweepIntervalMs ??
        intEnv(env, "CCP_RETENTION_SWEEP_MS", 60 * 60 * 1000, 1000),
    },
    claude: {
      bin: overrides.claude?.bin ?? env.CCP_CLAUDE_BIN ?? "claude",
      mock: overrides.claude?.mock ?? boolEnv(env, "CCP_CLAUDE_MOCK", false),
      disableBuiltinTools:
        overrides.claude?.disableBuiltinTools ??
        boolEnv(env, "CCP_CLAUDE_DISABLE_BUILTIN_TOOLS", true),
      extraArgs:
        overrides.claude?.extraArgs ??
        (env.CCP_CLAUDE_EXTRA_ARGS ? env.CCP_CLAUDE_EXTRA_ARGS.split(" ").filter(Boolean) : []),
      mcpBridgeEntry:
        overrides.claude?.mcpBridgeEntry ?? env.CCP_MCP_BRIDGE_ENTRY ?? defaultMcpBridgeEntry(),
    },
    logger: overrides.logger,
    clock: overrides.clock,
  };
  return config;
}
