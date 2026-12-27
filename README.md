# Central Claude Platform

A secure, single-owner platform for using one centrally hosted
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) installation from one or more of
your own computers.

- **No repository copy on the VPS.** Project files stay on your macOS or Windows machine. The
  local agent is the only component that reads or writes them, and an MCP bridge is the only path
  through which Claude can request local workspace operations.
- **Outbound-only connections.** Local agents connect to the gateway with an authenticated,
  encrypted WebSocket (WSS). The VPS never connects back to your computer.
- **Per-session isolation.** Every Claude session gets its own Claude CLI process, empty runtime
  directory, session-scoped MCP bridge token, transcript/log file and lifecycle state.
- **User-approved changes.** Patches are proposed with a unified diff and an expected file hash,
  then applied atomically only after you approve them in VS Code. Allowlisted tasks run only with
  explicit approval.
- **Revocable devices.** Device credentials are stored in the OS credential store (macOS Keychain
  or Windows DPAPI), never in plain text on the VPS. Revoking a device closes its connection
  immediately, wipes the local credential and stops its sessions.

> **Data-flow notice.** "Local workspace" means the repository is not cloned or stored on the VPS.
> File contents that Claude needs (through the MCP bridge), prompts, tool results and conversation
> transcripts **do pass through the VPS in memory and are sent to Anthropic's Claude API** for
> inference. VPS-side transcript/log files are plain JSONL protected by filesystem permissions, so
> use full-disk encryption and protected backups. See [docs/SECURITY.md](docs/SECURITY.md).

## Status

Phase 1–7 scaffolding is implemented with automated tests (unit + integration). See
[Known limitations and verification gaps](#known-limitations-and-verification-gaps) before relying
on it in production.

## Repository layout

```text
apps/
  server/             Gateway: HTTP/WS/IPC, pairing, sessions, Claude runner, admin API, CLI
  local-agent/        On-device agent: workspace registry, safe FS/git/patch/task ops, approvals, IPC
  mcp-bridge/         Stdio MCP server launched per Claude session; forwards tool calls over IPC
  vscode-extension/   VS Code activity-bar chat/approval UI that talks to the local agent
packages/
  protocol/           Shared wire message schemas, correlation rules, MCP tool arg schemas
  shared-types/       Shared domain types, defaults (exclusions, tasks, MCP tools)
  validation/         Path confinement, symlink checks, exclusion matching
  logging/            Structured JSON logger with secret redaction
tests/integration/    End-to-end tests (real sockets, MCP SDK client, mock Claude runner)
docs/                 Architecture, security, protocol, development, deployment, operations
deployment/           Nginx, systemd, env template and helper scripts
```

## Requirements

- Node.js **>= 22.5** (developed on Node 24.9; `node:sqlite` is loaded at runtime).
- pnpm 9 (`corepack enable && corepack prepare pnpm@9.15.9 --activate`, or `npm i -g pnpm@9`).
- macOS or Windows for the local agent and VS Code extension.
- On the VPS: the official Claude Code CLI, authenticated by the owner. Nothing in this repository
  bundles, extracts or shares Claude account credentials.

## Quick start (development, mock Claude)

```bash
pnpm install
pnpm -r run build        # build workspace packages and apps
pnpm typecheck
pnpm lint
pnpm test                # 83 tests across unit + integration suites

# Terminal 1 - gateway with a deterministic mock Claude runner (no CLI needed)
CCP_CLAUDE_MOCK=1 CCP_DATA_DIR=.data pnpm server

# Terminal 2 - issue a single-use pairing code (valid 300s by default)
CCP_DATA_DIR=.data pnpm server pairing-code

# Terminal 3 - start the local agent (serves loopback IPC on 127.0.0.1:43110)
pnpm agent
# In another terminal, pair and register a folder:
node apps/local-agent/dist/cli-entry.js pair --vps http://127.0.0.1:3000 --code <CODE> --name "Dev Mac"
node apps/local-agent/dist/cli-entry.js workspaces add /path/to/your/project --name "My Project"
```

`http://` is accepted only for loopback development URLs; any remote URL must be `https://`.
Without `CCP_CLAUDE_MOCK=1`, the gateway spawns the real `claude` CLI (see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).

## Local agent CLI

```text
central-agent run [--port <n>]                       Start the agent (IPC + outbound WSS)
central-agent status [--json]                        Pairing/connection/workspace status
central-agent pair --vps <url> --code <code> [--name <n>]
central-agent connect | disconnect
central-agent workspaces list
central-agent workspaces add <folder> [--name <n>]
central-agent workspaces remove <workspaceId>
central-agent logs [--lines <n>]
```

After build: `node apps/local-agent/dist/cli-entry.js <command>` (the package bin is
`central-agent`).

## Gateway CLI

```text
central-server serve [--port <n>] [--host <addr>]
central-server pairing-code [--ttl <seconds>]
central-server devices list | revoke <deviceId> | rotate <deviceId>
central-server sessions list
central-server audit list [--limit <n>]
central-server retention run
```

After build: `node apps/server/dist/cli.js <command>` (the package bin is `central-server`).

Admin HTTP endpoints (`/api/admin/*`) require `Authorization: Bearer $CCP_OWNER_TOKEN` and are
disabled when that variable is unset. They are intended for loopback/management access only; the
bundled Nginx configuration blocks them from the public internet.

## VS Code extension (development build)

```bash
pnpm --filter central-claude build      # compiles to apps/vscode-extension/out
```

Open `apps/vscode-extension` in VS Code and press `F5` (Extension Development Host), or package it
with `vsce package` (no VSIX is committed). Commands: Pair Device, Connect, Disconnect, Register
Workspace, Unregister Workspace, New Session, Resume Session, Stop Session, Show Session Logs,
Revoke Device (admin only). The webview uses DOM-only rendering (no `innerHTML`) with a nonce
based CSP. Extension settings `centralClaude.agentUrl` and `centralClaude.agentHome` must remain
loopback / local paths; no secrets are stored in VS Code settings.

## Documentation

| Document                                     | Contents                                                              |
| -------------------------------------------- | --------------------------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flows, data model, lifecycle, isolation              |
| [docs/SECURITY.md](docs/SECURITY.md)         | Threat model, auth, path security, approvals, revocation, limitations |
| [docs/PROTOCOL.md](docs/PROTOCOL.md)         | Wire protocol, HTTP/IPC APIs, MCP tools, Claude CLI integration       |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)   | Tooling, tests, environment variables, conventions                    |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)     | VPS setup, systemd, Nginx, TLS, pairing, upgrades, backup/restore     |
| [docs/OPERATIONS.md](docs/OPERATIONS.md)     | Runbooks, monitoring, retention, incident response                    |

## Known limitations and verification gaps

These are tracked honestly rather than hidden:

1. **Real Claude Code CLI integration is unverified in this environment.** The Claude CLI was not
   installed where this repository was built. The runner uses `--print --verbose --input-format
stream-json --output-format stream-json --strict-mcp-config --mcp-config <path> --allowedTools
<comma list>` and `--tools ""` (when `CCP_CLAUDE_DISABLE_BUILTIN_TOOLS=true`, the default).
   Run `deployment/scripts/verify-claude-cli.sh` on the VPS against the pinned CLI version and
   check `claude --help` / official docs before production use; flag names and stream-json shapes
   can change between CLI releases. Integration tests cover the mock runner, the real MCP bridge,
   and the MCP TypeScript SDK client.
2. **Application-level, not OS-level, session isolation.** Sessions have separate processes,
   directories, bridge tokens and server-enforced context, but all Claude CLI processes run as the
   same `claudehost` service user. There is no per-session OS sandbox/container yet; the guarantee
   that Claude can only touch the local workspace relies on the CLI restricting built-in tools
   (see item 1) and on MCP context binding.
3. **Extension UI was not exercised inside a live VS Code instance** (it compiles, and the
   loopback client protocol is covered indirectly through agent IPC tests). Verify on macOS and
   Windows.
4. **macOS Keychain / Windows DPAPI credential stores** are implemented via the `security` CLI and
   PowerShell `ProtectedData`, but only the file credential store is covered by tests in this
   environment (macOS). No signed installers or launchd/Windows service registration scripts are
   provided beyond examples in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
5. **Transcript/log files are plaintext** at rest on the VPS (mode 0600/0700 under the data dir).
   Enable full-disk encryption and protect backups.
