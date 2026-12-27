#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createLogger, silentLogger, type Logger } from "@ccp/logging";
import { LocalAgent } from "./agent.js";
import { defaultAgentHome, loadAgentConfig } from "./config.js";
import { WorkspaceRegistry } from "./workspace.js";

function usage(): string {
  return `central-agent <command>

Commands:
  run [--port <n>]                          Start the local agent (IPC + outbound WSS connection)
  status [--json]                           Show pairing and connection status
  login --vps <url> --username <user> [--password <pw>] [--name <n>]
                                            Sign in with a server account (or set CCP_ACCOUNT_PASSWORD)
  logout                                    Forget this device's credential on this computer
  pair --vps <url> --code <code> [--name <n>]  Pair this computer using a single-use code
  connect                                   Connect the running agent to the VPS
  disconnect                                Disconnect the running agent from the VPS
  workspaces list                           List registered local workspaces
  workspaces add <folder> [--name <n>]      Register a local folder as a workspace
  workspaces remove <workspaceId>           Unregister a workspace
  logs [--lines <n>]                        Show recent agent log lines

Environment: CCP_AGENT_HOME, CCP_AGENT_IPC_PORT, CCP_CREDENTIAL_STORE,
  CCP_AGENT_MAX_READ_BYTES, CCP_AGENT_APPROVAL_TIMEOUT_MS, CCP_CLAUDE ... see docs.`;
}

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function ipcPort(env: NodeJS.ProcessEnv): number {
  return Number(env.CCP_AGENT_IPC_PORT ?? "43110");
}

async function ipcCall(
  env: NodeJS.ProcessEnv,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; json: unknown } | null> {
  const home = defaultAgentHome(env);
  let token: string;
  try {
    token = fs.readFileSync(path.join(home, "ipc-token"), "utf8").trim();
  } catch {
    return null;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${ipcPort(env)}${apiPath}`, {
      method,
      headers: {
        "x-agent-token": token,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json()) as unknown;
    return { status: res.status, json };
  } catch {
    return null;
  }
}

function printWorkspaceList(workspaces: Array<Record<string, unknown>>): void {
  if (workspaces.length === 0) {
    console.log("No workspaces registered.");
    return;
  }
  for (const w of workspaces) {
    console.log(
      `${String(w.workspaceId ?? w.id)}  ${String(w.displayName ?? "")}  ${String(w.canonicalLocalPath ?? "")}`,
    );
  }
}

function appendLogFile(logFile: string, line: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(logFile);
      if (st.size > 5 * 1024 * 1024) fs.renameSync(logFile, `${logFile}.1`);
    } catch {
      /* no existing log */
    }
    fs.appendFileSync(logFile, line + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    /* logging must never crash */
  }
}

export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, sub, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(usage());
    return 0;
  }

  if (command === "run") {
    const portFlag = flag(argv, "--port");
    const config = loadAgentConfig(env, portFlag ? { ipc: { port: Number(portFlag) } } : {});
    const logFile = path.join(config.homeDir, "agent.log");
    const logger: Logger = createLogger({
      name: "local-agent",
      level: config.logLevel,
      sink: (line) => {
        process.stdout.write(line + "\n");
        appendLogFile(logFile, line);
      },
    });
    const agent = new LocalAgent({
      env,
      config: portFlag ? { ipc: { port: Number(portFlag) } } : {},
      logger,
    });
    await agent.start();
    const snap = agent.getSnapshot();
    console.log(
      `central-agent running. IPC: http://127.0.0.1:${agent.ipcPort} | paired: ${snap.paired ? "yes" : "no"} | connection: ${snap.connection.state}`,
    );
    if (!snap.paired) {
      console.log(
        "Sign in: central-agent login --vps https://your-vps --username <user>   (or pair: central-agent pair --vps <url> --code <pairing-code>)",
      );
    }
    let closing = false;
    const shutdown = async (signal: string) => {
      if (closing) return;
      closing = true;
      console.log(`Received ${signal}, stopping agent...`);
      await agent.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    await new Promise<void>(() => {});
    return 0;
  }

  if (command === "pair") {
    const vpsUrl = flag(argv, "--vps");
    const code = flag(argv, "--code");
    const name = flag(argv, "--name");
    if (!vpsUrl || !code) {
      console.error("Usage: central-agent pair --vps <url> --code <code> [--name <name>]");
      return 2;
    }
    const agent = new LocalAgent({ env, logger: silentLogger });
    try {
      const result = await agent.pair({ vpsUrl, code, displayName: name });
      console.log(`Paired successfully as device ${result.deviceId} (${result.deviceName}).`);
      console.log(`VPS: ${result.serverUrl}`);
      console.log("Start the agent with: central-agent run");
      return 0;
    } catch (err) {
      console.error(`Pairing failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      await agent.stop();
    }
  }

  if (command === "login") {
    const vpsUrl = flag(argv, "--vps");
    const username = flag(argv, "--username");
    const password = flag(argv, "--password") ?? env.CCP_ACCOUNT_PASSWORD;
    const name = flag(argv, "--name");
    if (!vpsUrl || !username || !password) {
      console.error(
        "Usage: central-agent login --vps <url> --username <user> [--password <pw>] [--name <name>]\n" +
          "       (or set CCP_ACCOUNT_PASSWORD instead of --password)",
      );
      return 2;
    }
    const agent = new LocalAgent({ env, logger: silentLogger });
    try {
      const result = await agent.login({ vpsUrl, username, password, displayName: name });
      const label = result.account
        ? `${result.account.displayName} (@${result.account.username})`
        : username;
      console.log(`Signed in as ${label} on device ${result.deviceId} (${result.deviceName}).`);
      console.log(`VPS: ${result.serverUrl}`);
      console.log("Start the agent with: central-agent run");
      return 0;
    } catch (err) {
      console.error(`Sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      await agent.stop();
    }
  }

  if (command === "logout") {
    const viaIpc = await ipcCall(env, "POST", "/api/logout", {});
    if (viaIpc && viaIpc.status === 200) {
      console.log("Signed out. The stored device credential was deleted.");
      return 0;
    }
    const agent = new LocalAgent({ env, logger: silentLogger });
    try {
      await agent.logout();
      console.log("Signed out. The stored device credential was deleted.");
      return 0;
    } finally {
      await agent.stop();
    }
  }

  if (command === "status") {
    const viaIpc = await ipcCall(env, "GET", "/api/status");
    if (viaIpc && viaIpc.status === 200) {
      const data = viaIpc.json as Record<string, unknown>;
      if (argv.includes("--json")) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const conn = (data.connection ?? {}) as Record<string, unknown>;
        const account = data.account as { displayName?: string; username?: string } | null;
        console.log(`Paired:      ${data.paired ? "yes" : "no"}`);
        console.log(
          `Account:     ${account ? `${account.displayName ?? account.username} (@${account.username})` : account === null ? "none (pairing-code device)" : "-"}`,
        );
        console.log(`Device:      ${data.deviceName ?? "-"} (${data.deviceId ?? "unpaired"})`);
        console.log(`VPS:         ${data.vpsUrl ?? "-"}`);
        console.log(
          `Connection:  ${conn.state ?? "unknown"}${conn.lastError ? ` (${conn.lastError})` : ""}`,
        );
        const ws = (data.workspaces as Array<Record<string, unknown>>) ?? [];
        console.log(`Workspaces:  ${ws.length}`);
        console.log(`Approvals:   ${String(data.pendingApprovals ?? 0)} pending`);
      }
      return 0;
    }
    const agent = new LocalAgent({ env, logger: silentLogger });
    const snap = agent.getSnapshot();
    if (argv.includes("--json")) {
      console.log(JSON.stringify(snap, null, 2));
    } else {
      console.log(`Agent IPC:   not reachable on port ${ipcPort(env)} (agent not running)`);
      console.log(`Paired:      ${snap.paired ? "yes" : "no"}`);
      console.log(`Device:      ${snap.deviceName} (${snap.deviceId ?? "unpaired"})`);
      console.log(`VPS:         ${snap.vpsUrl ?? "-"}`);
      console.log(`Workspaces:  ${snap.workspaces.length}`);
    }
    return 0;
  }

  if (command === "connect" || command === "disconnect") {
    const viaIpc = await ipcCall(env, "POST", `/api/${command}`);
    if (!viaIpc) {
      console.error("The local agent is not running.");
      return 1;
    }
    if (viaIpc.status !== 200) {
      console.error(JSON.stringify(viaIpc.json));
      return 1;
    }
    console.log(`Agent ${command} requested.`);
    return 0;
  }

  if (command === "workspaces") {
    if (sub === "list") {
      const viaIpc = await ipcCall(env, "GET", "/api/workspaces");
      if (viaIpc && viaIpc.status === 200) {
        printWorkspaceList(
          ((viaIpc.json as { workspaces?: Array<Record<string, unknown>> }).workspaces ??
            []) as Array<Record<string, unknown>>,
        );
        return 0;
      }
      const registry = new WorkspaceRegistry(defaultAgentHome(env));
      printWorkspaceList(
        registry.list().map((w) => ({
          workspaceId: w.id,
          displayName: w.displayName,
          canonicalLocalPath: w.canonicalLocalPath,
        })),
      );
      return 0;
    }
    if (sub === "add") {
      const folder = rest[0];
      const name = flag(rest, "--name");
      if (!folder) {
        console.error("Usage: central-agent workspaces add <folder> [--name <name>]");
        return 2;
      }
      const viaIpc = await ipcCall(env, "POST", "/api/workspaces", {
        path: path.resolve(folder),
        ...(name ? { displayName: name } : {}),
      });
      if (viaIpc) {
        if (viaIpc.status === 201) {
          const ws = (viaIpc.json as { workspace: { workspaceId: string; displayName: string } })
            .workspace;
          console.log(`Registered workspace ${ws.workspaceId} (${ws.displayName}).`);
          return 0;
        }
        console.error(JSON.stringify(viaIpc.json));
        return 1;
      }
      const registry = new WorkspaceRegistry(defaultAgentHome(env));
      const ws = await registry.register(path.resolve(folder), name);
      console.log(
        `Registered workspace ${ws.id} (${ws.displayName}). Start/restart the agent to sync it with the VPS.`,
      );
      return 0;
    }
    if (sub === "remove") {
      const id = rest[0];
      if (!id) {
        console.error("Usage: central-agent workspaces remove <workspaceId>");
        return 2;
      }
      const viaIpc = await ipcCall(env, "DELETE", `/api/workspaces/${encodeURIComponent(id)}`);
      if (viaIpc) {
        if (viaIpc.status === 200) {
          console.log(`Removed workspace ${id}.`);
          return 0;
        }
        console.error(JSON.stringify(viaIpc.json));
        return 1;
      }
      const registry = new WorkspaceRegistry(defaultAgentHome(env));
      const removed = registry.unregister(id);
      console.log(removed ? `Removed workspace ${id}.` : "Workspace not found.");
      return removed ? 0 : 1;
    }
    console.error(`Unknown workspaces subcommand: ${sub ?? ""}\n\n${usage()}`);
    return 2;
  }

  if (command === "logs") {
    const logFile = path.join(defaultAgentHome(env), "agent.log");
    const linesRaw = flag(argv, "--lines");
    const lines = linesRaw ? Math.max(1, Math.min(2000, Number(linesRaw) || 100)) : 100;
    try {
      const content = fs.readFileSync(logFile, "utf8").trimEnd().split("\n");
      console.log(content.slice(-lines).join("\n"));
      return 0;
    } catch {
      console.log("No agent log file found.");
      return 0;
    }
  }

  console.error(`Unknown command: ${[command, sub].filter(Boolean).join(" ")}\n\n${usage()}`);
  return 2;
}
