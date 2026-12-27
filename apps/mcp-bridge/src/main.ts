#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLogger, type LogLevel } from "@ccp/logging";
import { createBridgeServer } from "./bridge.js";
import { HttpIpcClient } from "./ipc.js";

async function main(): Promise<void> {
  // MCP stdio uses stdout exclusively for protocol traffic. All logging goes to stderr.
  const logger = createLogger({
    name: "mcp-bridge",
    level: (["debug", "info", "warn", "error"].includes(process.env.CCP_LOG_LEVEL ?? "")
      ? process.env.CCP_LOG_LEVEL
      : "warn") as LogLevel,
    sink: (line) => process.stderr.write(line + "\n"),
  });

  const sessionId = process.env.CCP_SESSION_ID;
  const bridgeToken = process.env.CCP_BRIDGE_TOKEN;
  const ipcSocket = process.env.CCP_IPC_SOCKET;
  if (!sessionId || !bridgeToken || !ipcSocket) {
    logger.error("Missing required environment (CCP_SESSION_ID, CCP_BRIDGE_TOKEN, CCP_IPC_SOCKET)");
    process.exit(1);
  }

  const client = new HttpIpcClient({ socketPath: ipcSocket, sessionId, bridgeToken });
  const server = createBridgeServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("MCP bridge connected", { sessionId });
}

main().catch((err) => {
  process.stderr.write(`mcp-bridge fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
