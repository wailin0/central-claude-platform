import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadServerConfig } from "./config.js";
import { MetadataStore } from "./db.js";
import { createGateway } from "./gateway/server.js";
import {
  generateDeviceCredential,
  generatePairingCode,
  hashPairingCode,
  hashPassword,
  sha256Hex,
} from "./auth.js";

function usage(): string {
  return `central-server <command>

Commands:
  serve [--port <n>] [--host <addr>]       Start the gateway (HTTP/WS/IPC)
  account list                             List accounts
  account create <username> [--display-name <name>] [--role admin|user]
                 [--password <pw>]         Create an account (or set CCP_ACCOUNT_PASSWORD)
  account password <username> [--password <pw>]
                                           Set an account password
  pairing-code [--ttl <seconds>]           Create a single-use pairing code (default 300s, max 600s)
  devices list                             List paired devices
  devices revoke <deviceId>                Revoke a device credential
  devices rotate <deviceId>                Issue a new device credential (prints it once)
  sessions list                            List sessions
  audit list [--limit <n>]                 Show recent audit events
  retention run                            Apply configured retention policy now

Environment: CCP_DATA_DIR, CCP_DB_PATH, CCP_OWNER_TOKEN, CCP_PORT, CCP_HOST,
  CCP_CLAUDE_BIN, CCP_CLAUDE_MOCK, CCP_HEARTBEAT_INTERVAL_MS, etc.
  See docs/DEPLOYMENT.md for the full list.`;
}

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function openStoreForCli(): { store: MetadataStore; dataDir: string; dbPath: string } {
  const config = loadServerConfig();
  if (config.dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  }
  return {
    store: new MetadataStore(config.dbPath),
    dataDir: config.dataDir,
    dbPath: config.dbPath,
  };
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, sub, ...rest] = argv;

  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(usage());
    return 0;
  }

  if (command === "serve") {
    const config = loadServerConfig(process.env, {
      ...(flag(argv, "--port") ? { port: Number(flag(argv, "--port")) } : {}),
      ...(flag(argv, "--host") ? { host: flag(argv, "--host")! } : {}),
    });
    if (!config.ownerToken) {
      console.warn("Warning: CCP_OWNER_TOKEN is not set; admin HTTP API is disabled.");
    }
    const gateway = await createGateway({
      ...(flag(argv, "--port") ? { port: Number(flag(argv, "--port")) } : {}),
      ...(flag(argv, "--host") ? { host: flag(argv, "--host")! } : {}),
    });
    await gateway.listen();
    console.log(`central-claude gateway listening on ${gateway.url} (ws: ${gateway.wsUrl})`);
    let closing = false;
    const shutdown = async (signal: string) => {
      if (closing) return;
      closing = true;
      console.log(`Received ${signal}, shutting down...`);
      await gateway.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    // Keep event loop alive.
    await new Promise<void>(() => {});
    return 0;
  }

  if (command === "pairing-code") {
    const ttlRaw = flag(argv, "--ttl");
    const ttlSeconds = ttlRaw ? Number(ttlRaw) : 300;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > 600) {
      console.error("--ttl must be between 10 and 600 seconds");
      return 2;
    }
    const { store } = openStoreForCli();
    try {
      const code = generatePairingCode();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
      store.createPairingCode(hashPairingCode(code), now.toISOString(), expiresAt, "owner");
      store.insertAudit(
        {
          actorType: "owner",
          actorId: "owner",
          action: "pairing_code.create",
          resourceType: "pairing_code",
          resourceId: "new",
          outcome: "allowed",
          details: { expiresAt },
        },
        now.toISOString(),
      );
      console.log(`Pairing code: ${code}`);
      console.log(`Expires at:   ${expiresAt} (single use)`);
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === "account") {
    const { store } = openStoreForCli();
    try {
      if (sub === "list") {
        const accounts = store.listAccounts();
        if (accounts.length === 0) console.log("No accounts.");
        for (const a of accounts) {
          console.log(
            `${a.id}  @${a.username}  ${a.role}  ${a.disabledAt ? `disabled(${a.disabledAt})` : "active"}  display=${JSON.stringify(a.displayName)}  lastLogin=${a.lastLoginAt ?? "never"}`,
          );
        }
        return 0;
      }
      const usernameRaw = sub === "password" ? rest.find((r) => !r.startsWith("--")) : sub;
      const username = (usernameRaw ?? "").trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
        console.error(
          "Usage: central-server account create <username> [--password <pw>] [--display-name <name>] [--role admin|user]\n" +
            "       central-server account password <username> [--password <pw>]\n" +
            "Username must be 3-32 chars: a-z, 0-9, dot, underscore, hyphen.",
        );
        return 2;
      }
      const password = flag(argv, "--password") ?? process.env.CCP_ACCOUNT_PASSWORD;
      if (!password || password.length < 10 || password.length > 200) {
        console.error(
          "A password of 10-200 characters is required (--password or CCP_ACCOUNT_PASSWORD).",
        );
        return 2;
      }
      const now = new Date().toISOString();
      if (sub === "password") {
        const existing = store.getAccountByUsername(username);
        if (!existing) {
          console.error("Account not found");
          return 1;
        }
        store.setAccountPasswordHash(existing.id, hashPassword(password), now);
        store.deleteAccountSessionsForAccount(existing.id);
        console.log(
          `Password updated for @${existing.username}. Existing admin sessions were signed out.`,
        );
        return 0;
      }
      const existing = store.getAccountByUsername(username);
      if (existing) {
        console.error(`Account @${username} already exists.`);
        return 1;
      }
      const role = flag(argv, "--role") === "admin" ? "admin" : "user";
      const displayName = (flag(argv, "--display-name") ?? username).slice(0, 80);
      if (displayName.length === 0) {
        console.error("--display-name must not be empty");
        return 2;
      }
      const account = store.createAccount({
        id: crypto.randomUUID(),
        username,
        displayName,
        role,
        passwordHash: hashPassword(password),
        createdAt: now,
        updatedAt: now,
      });
      store.insertAudit(
        {
          actorType: "owner",
          actorId: "owner",
          action: "account.create",
          resourceType: "account",
          resourceId: account.id,
          outcome: "allowed",
          details: { username: account.username, role: account.role, source: "cli" },
        },
        now,
      );
      console.log(`Account created: @${account.username} (${account.role}) id=${account.id}`);
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === "devices") {
    const { store } = openStoreForCli();
    try {
      if (sub === "list") {
        const devices = store.listDevices();
        if (devices.length === 0) console.log("No paired devices.");
        for (const d of devices) {
          console.log(
            `${d.id}  ${d.displayName}  ${d.platform}  ${d.revokedAt ? `revoked(${d.revokedAt})` : "active"}  lastSeen=${d.lastSeenAt ?? "never"}`,
          );
        }
        return 0;
      }
      if (sub === "revoke") {
        const deviceId = rest[0];
        if (!deviceId) {
          console.error("Usage: central-server devices revoke <deviceId>");
          return 2;
        }
        const device = store.getDevice(deviceId);
        if (!device) {
          console.error("Device not found");
          return 1;
        }
        const changed = store.revokeDevice(deviceId, new Date().toISOString());
        store.insertAudit(
          {
            actorType: "owner",
            actorId: "owner",
            action: "device.revoke",
            resourceType: "device",
            resourceId: deviceId,
            outcome: "allowed",
            details: { source: "cli", alreadyRevoked: !changed },
          },
          new Date().toISOString(),
        );
        console.log(`Device ${deviceId} revoked${changed ? "" : " (was already revoked)"}.`);
        console.log(
          "A running gateway rejects this device on its next message and closes the socket within the heartbeat window.",
        );
        return 0;
      }
      if (sub === "rotate") {
        const deviceId = rest[0];
        if (!deviceId) {
          console.error("Usage: central-server devices rotate <deviceId>");
          return 2;
        }
        const device = store.getDevice(deviceId);
        if (!device) {
          console.error("Device not found");
          return 1;
        }
        if (device.revokedAt) {
          console.error("Cannot rotate a revoked device; pair it again.");
          return 1;
        }
        const credential = generateDeviceCredential();
        store.updateDeviceCredentialHash(deviceId, sha256Hex(credential));
        store.insertAudit(
          {
            actorType: "owner",
            actorId: "owner",
            action: "device.rotate_credential",
            resourceType: "device",
            resourceId: deviceId,
            outcome: "allowed",
            details: { source: "cli" },
          },
          new Date().toISOString(),
        );
        console.log(`New credential for ${deviceId} (shown once, store it securely):`);
        console.log(credential);
        console.log(
          "The running gateway closes the old connection on its next check; update the agent credential store.",
        );
        return 0;
      }
      console.error(`Unknown devices subcommand: ${sub ?? ""}\n\n${usage()}`);
      return 2;
    } finally {
      store.close();
    }
  }

  if (command === "sessions" && sub === "list") {
    const { store } = openStoreForCli();
    try {
      const sessions = store.listAllSessions();
      if (sessions.length === 0) console.log("No sessions.");
      for (const s of sessions) {
        console.log(
          `${s.id}  ${s.state}  device=${s.deviceId}  workspace=${s.workspaceId}  title=${JSON.stringify(s.title)}  updated=${s.updatedAt}${s.lastError ? `  error=${JSON.stringify(s.lastError)}` : ""}`,
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === "audit" && sub === "list") {
    const { store } = openStoreForCli();
    try {
      const limitRaw = flag(rest, "--limit");
      const limit = limitRaw ? Number(limitRaw) : 100;
      const events = store.listAudit(Number.isFinite(limit) ? limit : 100);
      for (const e of events) {
        console.log(
          `${e.timestamp}  ${e.outcome.padEnd(7)}  ${e.actorType}:${e.actorId}  ${e.action}  ${e.resourceType}:${e.resourceId}  ${JSON.stringify(e.details)}`,
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === "retention" && sub === "run") {
    const gateway = await createGateway({});
    try {
      const result = gateway.runRetention();
      console.log(JSON.stringify(result));
      return 0;
    } finally {
      await gateway.close();
    }
  }

  console.error(`Unknown command: ${[command, sub].filter(Boolean).join(" ")}\n\n${usage()}`);
  return 2;
}
