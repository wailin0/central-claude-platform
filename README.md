# Central Claude Platform

A platform for using one centrally hosted
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) installation from one or more of
your own computers, with per-person server accounts.

- **Account sign-in in VS Code.** Each user signs in from the extension with a username and
  password created by the server admin. The local agent exchanges them for a revocable device
  credential; the password is never stored on the client. One-time pairing codes remain
  available as a fallback.
- **Server-hosted admin website.** The gateway serves `/admin`, where admins create/disable
  accounts, review devices and sessions, and inspect per-account token usage and estimated cost.
  Usage is read from Claude CLI stream-json fields when the CLI reports them; when it does not,
  the dashboard labels those turns as rough estimates.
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
- **Revocable devices and accounts.** Device credentials are stored in the OS credential store
  (macOS Keychain or Windows DPAPI), never in plain text on the VPS. Revoking a device closes its
  connection immediately and stops its sessions; disabling an account signs it out everywhere and
  revokes all of its devices.

> **Data-flow notice.** "Local workspace" means the repository is not cloned or stored on the VPS.
> File contents that Claude needs (through the MCP bridge), prompts, tool results and conversation
> transcripts **do pass through the VPS in memory and are sent to Anthropic's Claude API** for
> inference. VPS-side transcript/log files are plain JSONL protected by filesystem permissions, so
> use full-disk encryption and protected backups. See [docs/SECURITY.md](docs/SECURITY.md).

## Status

Phase 1–7 scaffolding plus server accounts, the server-hosted admin website and per-account
usage reporting are implemented with automated tests (unit + integration). See
[Known limitations and verification gaps](#known-limitations-and-verification-gaps) before relying
on it in production.

## Repository layout

```text
apps/
  server/             Gateway: HTTP/WS/IPC, accounts, pairing, sessions, Claude runner, admin web/API, CLI
  local-agent/        On-device agent: account login, workspace registry, safe FS/git/patch/task ops, approvals, IPC
  mcp-bridge/         Stdio MCP server launched per Claude session; forwards tool calls over IPC
  vscode-extension/   VS Code activity-bar chat/approval UI with its own account sign-in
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
pnpm test                # 105 tests across unit + integration suites

# Terminal 1 - gateway with a deterministic mock Claude runner (no CLI needed)
CCP_CLAUDE_MOCK=1 CCP_DATA_DIR=.data pnpm server

# Terminal 2 - create an admin account (fallback/bootstrap; the /admin website can also do this)
CCP_DATA_DIR=.data node apps/server/dist/cli.js account create admin --role admin \
  --display-name "Server Owner" --password "change-this-password"
# Open http://127.0.0.1:3000/admin in a browser to sign in and create accounts for users.

# Terminal 3 - start the local agent (serves loopback IPC on 127.0.0.1:43110)
pnpm agent
# In another terminal, sign in or pair and register a folder:
node apps/local-agent/dist/cli-entry.js login --vps http://127.0.0.1:3000 --username admin --password "change-this-password" --name "Dev Mac"
node apps/local-agent/dist/cli-entry.js workspaces add /path/to/your/project --name "My Project"
# (Pairing codes still work: `pnpm server pairing-code` then `central-agent pair --vps <url> --code <code>`.)
```

`http://` is accepted only for loopback development URLs; any remote URL must be `https://`
unless the local agent explicitly sets `CCP_ALLOW_INSECURE_HTTP=true` (needed only for direct-IP
HTTP access to the admin site; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).
Without `CCP_CLAUDE_MOCK=1`, the gateway spawns the real `claude` CLI (see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).

## Local agent CLI

```text
central-agent run [--port <n>]                       Start the agent (IPC + outbound WSS)
central-agent status [--json]                        Pairing/connection/workspace status
central-agent login --vps <url> --username <user> [--password <pw>] [--name <n>]
central-agent logout                                 Delete this device's credential and sign out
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
central-server account list
central-server account create <username> [--display-name <name>] [--role admin|user] [--password <pw>]
central-server account password <username> [--password <pw>]
central-server pairing-code [--ttl <seconds>]
central-server devices list | revoke <deviceId> | rotate <deviceId>
central-server sessions list
central-server audit list [--limit <n>]
central-server retention run
```

After build: `node apps/server/dist/cli.js <command>` (the package bin is `central-server`).
`account create` and `account password` take the password from `--password` or
`CCP_ACCOUNT_PASSWORD`, so it need not remain in shell history.

## Admin website

The gateway serves a self-contained admin console at `http://<gateway>/admin` (through the
bundled Nginx vhost: `https://your.domain.example/admin`; directly on the VPS:
`http://127.0.0.1:3000/admin`).

- **First run.** When no accounts exist, `/admin` shows a setup form to create the first admin.
  If `CCP_OWNER_TOKEN` is configured, that token is required as the one-time setup token. Without
  it, setup is allowed only from a direct loopback request (no proxy). You can always bootstrap
  from the CLI with `central-server account create <name> --role admin`.
- **Sign in.** Admins sign in with username/password. Sessions are random tokens stored only as
  SHA-256 hashes; the cookie is `HttpOnly`, `SameSite=Strict`, `Path=/admin` and `Secure` when
  HTTPS is detected (`CCP_TRUST_PROXY=1` behind Nginx).
- **Manage.** Create accounts (user or admin), disable/enable accounts (disabling revokes all of
  the account's devices and signs it out everywhere), reset passwords, and revoke devices.
- **Usage.** The admin site lists devices, sessions, last login, and token usage per account:
  input/output/cache-write/cache-read tokens, turns, model breakdown, daily series and cost (USD)
  when Claude CLI reports it. Turns with no CLI usage fields are stored with `estimated=true`
  and shown as estimates (~4 characters per token, cost left blank). Usage rows are retained
  with the audit retention window (`CCP_AUDIT_RETENTION_DAYS`).

The legacy owner HTTP API (`/api/admin/*`) still requires
`Authorization: Bearer $CCP_OWNER_TOKEN` and is disabled when that variable is unset. It is
intended for loopback/management access only; the bundled Nginx configuration blocks it from the
public internet while exposing `/admin` for the admin website.

### Direct-IP access (no domain/TLS yet)

To reach the admin site by server IP without Nginx, set `CCP_HOST=0.0.0.0` in the gateway
environment and browse to `http://<server-ip>:3000/admin`. **This speaks plain HTTP: passwords,
session cookies and admin data cross the network unencrypted.** Use it only on a trusted LAN or
while testing, restrict port 3000 with a firewall/security-group allowlist for your own IP,
and prefer TLS via Nginx (or an SSH tunnel: `ssh -L 3000:127.0.0.1:3000 user@server`). For the VS
Code extension to sign in to an `http://<server-ip>:3000` URL, the local agent must allow
insecure HTTP (`CCP_ALLOW_INSECURE_HTTP=true`); prefer HTTPS for real use. Do not leave
`CCP_HOST=0.0.0.0` with the firewall open to the internet.

## VS Code extension (development build)

```bash
pnpm --filter central-claude build      # compiles to apps/vscode-extension/out
```

Open `apps/vscode-extension` in VS Code and press `F5` (Extension Development Host), or package it
with `vsce package` (no VSIX is committed). The view shows a **Sign in** card (server URL,
username, password, optional device name) when this computer is not signed in, with a
"Pair with a one-time code" fallback. After sign-in the header shows
`Signed in as <display name> (@username)` with a **Sign out** button that deletes the stored device
credential locally. Commands: Sign In to Account, Sign Out, Pair Device, Connect, Disconnect,
Register Workspace, Unregister Workspace, New Session, Resume Session, Stop Session, Show Session
Logs, Revoke Device (admin only). The webview uses DOM-only rendering (no `innerHTML`) with a
nonce-based CSP. Extension settings `centralClaude.agentUrl` and `centralClaude.agentHome` must
remain loopback / local paths; no secrets are stored in VS Code settings (the password is only
forwarded to the local agent for the login request and never persisted there).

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
6. **Claude CLI usage fields are parsed defensively but not verified against a live CLI.** The
   runner reads `usage` / `total_cost_usd` from stream-json `result` and `assistant` events; when
   those fields are absent it records a flagged estimate from text length. Check real values with
   your pinned CLI version (see [docs/OPERATIONS.md](docs/OPERATIONS.md)) before treating token or
   cost figures as billing-accurate.
7. **The admin website is served over plain HTTP when reached directly by server IP.** Use the
   bundled Nginx TLS vhost (or an SSH tunnel) in production; passwords and session cookies are not
   protected on direct HTTP.
