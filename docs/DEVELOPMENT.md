# Development Guide

## 1. Prerequisites

- Node.js **>= 22.5** (developed and tested on Node 24.9; `node:sqlite` is required at runtime).
- pnpm 9 (`corepack enable && corepack prepare pnpm@9.15.9 --activate`, or `npm i -g pnpm@9`).
- Optional for real-claude runs: the official Claude Code CLI on `PATH` (or `CCP_CLAUDE_BIN`).

## 2. Layout

| Path                    | Description                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`     | Zod schemas for wire messages, operations, pairing API, correlation rules                                                                       |
| `packages/shared-types` | Shared TS types, `DEFAULT_EXCLUSIONS`, `DEFAULT_TASKS`, `DEFAULT_MCP_TOOLS`                                                                     |
| `packages/validation`   | Path confinement, traversal/absolute/symlink handling, exclusion matcher                                                                        |
| `packages/logging`      | JSON logger with recursive secret redaction and `silentLogger`                                                                                  |
| `apps/server`           | Gateway (`central-server`): HTTP admin/pairing/account API, admin website `/admin`, WSS `/ws`, IPC socket, sessions, usage capture, SQLite, CLI |
| `apps/local-agent`      | On-device agent (`central-agent`): account login/sign-out, workspace registry, FS/git/patch/task ops, approvals, loopback IPC, WSS client       |
| `apps/mcp-bridge`       | Stdio MCP server run by Claude CLI per session                                                                                                  |
| `apps/vscode-extension` | VS Code extension (webview UI with account sign-in + loopback client)                                                                           |
| `tests/integration`     | End-to-end tests over real sockets and the real MCP bridge                                                                                      |
| `docs/`, `deployment/`  | Documentation and VPS deployment assets                                                                                                         |

## 3. Common commands

```bash
pnpm install                 # workspace dependencies
pnpm -r run build            # compile every workspace package/app (must run before integration tests)
pnpm -r run typecheck        # tsc --noEmit
pnpm lint                    # eslint (flat config)
pnpm format                  # prettier --write .
pnpm format:check
pnpm test                    # vitest run (unit + integration)
pnpm exec vitest run tests/integration/platform.test.ts   # single suite
pnpm test:watch
```

The integration tests import workspace packages through their built `dist/` output (apps import
`@ccp/*` package entry points resolved from `node_modules`), so run `pnpm -r run build` after
changing anything under `packages/` before running `pnpm test`. Vitest aliases sources for tests
under each package/app, but cross-app imports still need the built output.

`node:sqlite` prints `ExperimentalWarning: SQLite is an experimental feature` on newer Node
versions — expected and harmless.

## 4. Running a local stack (mock Claude)

```bash
# Terminal 1: gateway on http://127.0.0.1:3000 with deterministic mock Claude runner
CCP_CLAUDE_MOCK=1 CCP_DATA_DIR=.data CCP_OWNER_TOKEN=dev-owner-token pnpm server

# Terminal 2: create an admin account (or open http://127.0.0.1:3000/admin and use the setup form)
CCP_DATA_DIR=.data node apps/server/dist/cli.js account create admin --role admin \
  --display-name "Dev Owner" --password "dev-password-123"

# Terminal 3: local agent (loopback IPC on 127.0.0.1:43110)
pnpm agent

# Terminal 4: sign in with the account, register a workspace, create a session
node apps/local-agent/dist/cli-entry.js login --vps http://127.0.0.1:3000 \
  --username admin --password "dev-password-123" --name "Dev Laptop"
node apps/local-agent/dist/cli-entry.js workspaces add "$PWD" --name "Repo"
```

You can also sign in over the loopback IPC directly (pairing via `POST /api/pair` still works as
a fallback when a pairing code was issued with `pnpm server pairing-code`):

```bash
TOKEN=$(cat ~/.central-claude-agent/ipc-token)
curl -s -X POST http://127.0.0.1:43110/api/login \
  -H "x-agent-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"vpsUrl":"http://127.0.0.1:3000","username":"admin","password":"dev-password-123","displayName":"Dev Laptop"}'
```

Without `CCP_CLAUDE_MOCK=1` the gateway spawns `claude` from `CCP_CLAUDE_BIN`. `http://` is accepted
for loopback URLs only; remote URLs must be `https://` unless the local agent sets
`CCP_ALLOW_INSECURE_HTTP=true`.

## 5. Tests

| Suite                                 | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/logging/test`               | Redaction of keys/patterns, depth/length bounds, logger output                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `packages/protocol/test`              | Envelopes, strict schemas, size limits, correlation rules, MCP tool argument strictness                                                                                                                                                                                                                                                                                                                                                                                                      |
| `packages/validation/test`            | Traversal/absolute/UNC/`~` rejection, symlink escape, exclusion patterns, workspace-relative non-existent paths                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/server/test/runner.test.ts`     | CLI args/env scrubbing, mock runner prompt/stop lifecycle, stream-json normalisation, usage/model extraction on assistant/result events                                                                                                                                                                                                                                                                                                                                                      |
| `apps/server/test/auth.test.ts`       | scrypt password hashing/verification, session/device token generation and hashing, production config validation for new rate-limit env vars                                                                                                                                                                                                                                                                                                                                                  |
| `apps/local-agent/test`               | Workspace registry, FS read/list/search, exclusions, git ops, patch proposal/conflict/expiry, task allowlist/env, approval timeouts/cancellation, operation dispatch                                                                                                                                                                                                                                                                                                                         |
| `tests/integration/pairing.test.ts`   | Health, owner-token admin, disabled admin, single-use/expired pairing codes, credential hashing, audit, rate limit                                                                                                                                                                                                                                                                                                                                                                           |
| `tests/integration/accounts.test.ts`  | Admin site status/setup (owner-token and loopback rules), cookie login/logout/me/password, account create/list/disable/enable/password reset, device login success/401/403/429, admin overview + per-account usage detail, disabling revokes devices and blocks WebSockets/requests, usage attribution (`claude-result`, `claude-assistant`, estimated), workspace transfer on re-login, local-agent IPC login/logout, CSP/assets/root redirect, Origin checks, legacy admin API still works |
| `tests/integration/platform.test.ts`  | Local IPC (token/Host/Origin), SSE, WS auth + negative protocol tests, correlation/timeouts/late responses, session ownership, MCP bridge over real stdio + SDK client, exclusions/traversal/absolute/argument injection, git, patch approval/deny/conflict/no-reuse, task approval/deny/unknown/extra-args/timeout, prompt streaming, history/logs, stop/resume + token rotation, disconnect/reconnect + no replay, revocation                                                              |
| `tests/integration/retention.test.ts` | Defaults/config, transcript 30-day and audit 90-day sweeps with injected clock, active session skip, pairing code purge                                                                                                                                                                                                                                                                                                                                                                      |

Integration-test notes:

- **One WebSocket per device.** The local agent owns the device's WebSocket. Raw protocol tests
  use throwaway devices paired through the admin API (`pairRogueDevice`/`openRogueSocket`). Never
  open a second socket with a device credential while a `LocalAgent` for that device is connected.
- Extension commands are exercised by calling `POST /api/request` on the agent IPC and observing
  `GET /api/events` SSE, mirroring what the VS Code extension does.
- Tests use `CCP_CLAUDE_MOCK=1` semantics (`claude.mock: true`) with the real MCP bridge binary
  (`apps/mcp-bridge/dist/main.js`), so `pnpm -r run build` is required.
- The gateway IPC socket path must be short (macOS Unix socket limit ~104 bytes); tests use
  `/tmp/ccp-it-<pid>-<rand>.sock` and remove it in `afterAll`.

## 6. Environment variables

### Gateway (`apps/server`)

| Variable                           | Default                        | Notes                                                 |
| ---------------------------------- | ------------------------------ | ----------------------------------------------------- |
| `CCP_HOST` / `CCP_PORT`            | `127.0.0.1` / `3000`           | Bind address (Nginx proxies to it)                    |
| `CCP_DATA_DIR`                     | `.data`                        | Data directory (DB, logs, runtime dirs, IPC socket)   |
| `CCP_DB_PATH`                      | `<dataDir>/metadata.sqlite`    | SQLite file (`:memory:` for tests)                    |
| `CCP_IPC_SOCKET`                   | `<dataDir>/gateway-ipc.sock`   | MCP bridge IPC socket (named pipe default on Windows) |
| `CCP_OWNER_TOKEN`                  | unset (admin API disabled)     | Bearer token for `/api/admin/*`                       |
| `CCP_TRUST_PROXY`                  | `false`                        | Trust `X-Forwarded-For` (only behind Nginx)           |
| `CCP_LOG_LEVEL`                    | `info`                         | `debug`/`info`/`warn`/`error`                         |
| `CCP_HEARTBEAT_INTERVAL_MS`        | `25000`                        | Heartbeat interval advertised to agents               |
| `CCP_MISSED_HEARTBEAT_THRESHOLD`   | `3`                            | Missed intervals before disconnect                    |
| `CCP_PAIRING_TTL_MS`               | `300000`                       | Pairing code lifetime                                 |
| `CCP_PAIRING_RATE_LIMIT`           | `10`                           | Pairing attempts per IP per window                    |
| `CCP_PAIRING_RATE_WINDOW_MS`       | `300000`                       | Pairing rate-limit window                             |
| `CCP_LOGIN_RATE_LIMIT`             | `10`                           | Device/admin login + setup attempts per IP per window |
| `CCP_LOGIN_RATE_WINDOW_MS`         | `300000`                       | Login rate-limit window                               |
| `CCP_MAX_MESSAGE_BYTES`            | `1048576`                      | WebSocket frame/message limit                         |
| `CCP_MAX_BODY_BYTES`               | `2097152`                      | HTTP body limit (pairing is capped at 4 KiB)          |
| `CCP_REQUEST_TIMEOUT_MS`           | `30000`                        | Filesystem/git operation deadline                     |
| `CCP_APPROVAL_TIMEOUT_MS`          | `300000`                       | Added to patch/task operation deadlines               |
| `CCP_TASK_RUN_MAX_MS`              | `310000`                       | Added to task operation deadlines                     |
| `CCP_MAX_PENDING_PER_DEVICE`       | `64`                           | Pending `agent.request` cap per device                |
| `CCP_TRANSCRIPT_RETENTION_DAYS`    | `30`                           | Transcript/log retention                              |
| `CCP_AUDIT_RETENTION_DAYS`         | `90`                           | Audit row retention                                   |
| `CCP_RETENTION_SWEEP_MS`           | `3600000`                      | Sweep interval                                        |
| `CCP_CLAUDE_BIN`                   | `claude`                       | Claude Code CLI executable                            |
| `CCP_CLAUDE_MOCK`                  | `false`                        | `1` uses `MockClaudeRunner` (no real CLI)             |
| `CCP_CLAUDE_DISABLE_BUILTIN_TOOLS` | `true`                         | Passes `--tools ""` to the CLI                        |
| `CCP_CLAUDE_EXTRA_ARGS`            | empty                          | Space-separated extra CLI args                        |
| `CCP_MCP_BRIDGE_ENTRY`             | `apps/mcp-bridge/dist/main.js` | Absolute path to the built bridge entry               |

### Local agent (`apps/local-agent`)

| Variable                          | Default                       | Notes                                                            |
| --------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `CCP_AGENT_HOME`                  | `~/.central-claude-agent`     | State, `ipc-token`, workspaces, credentials (file fallback), log |
| `CCP_AGENT_IPC_PORT`              | `43110`                       | Loopback port (`0` = ephemeral)                                  |
| `CCP_CREDENTIAL_STORE`            | `auto`                        | `keychain` (macOS) / `dpapi` (Windows) / `file` (dev fallback)   |
| `CCP_AGENT_AUTO_CONNECT`          | `true`                        | Connect on `run` when paired                                     |
| `CCP_AGENT_LOG_LEVEL`             | `info`                        | Agent log level                                                  |
| `CCP_AGENT_EXCLUSIONS`            | built-in `DEFAULT_EXCLUSIONS` | Comma-separated glob overrides                                   |
| `CCP_AGENT_MAX_READ_BYTES`        | `1048576`                     | Max `file.read` size                                             |
| `CCP_AGENT_MAX_SEARCH_FILE_BYTES` | `262144`                      | Max file size scanned by search                                  |
| `CCP_AGENT_SEARCH_TIMEOUT_MS`     | `5000`                        | Search time budget                                               |
| `CCP_AGENT_APPROVAL_TIMEOUT_MS`   | `300000`                      | Pending approval TTL                                             |
| `CCP_AGENT_RECONNECT_BASE_MS`     | `500`                         | Reconnect backoff base                                           |
| `CCP_AGENT_RECONNECT_MAX_MS`      | `30000`                       | Reconnect backoff cap                                            |
| `CCP_ALLOW_INSECURE_HTTP`         | `false`                       | Allow non-loopback `http://` VPS URLs (development only)         |
| `CCP_AGENT_TLS_INSECURE`          | `false`                       | Skip TLS verification (development only)                         |

Per-workspace tasks are stored in `<agentHome>/workspaces.json` (`tasks` array). Each task has
`id`, `label`, `command`, `args`, `mayModifyFiles`, `timeoutMs`, `expectedSideEffects`, and
optionally `allowExtraArgs`. The bridge session environment receives only `CCP_SESSION_ID`,
`CCP_BRIDGE_TOKEN` and `CCP_IPC_SOCKET`.

## 7. Code conventions

- TypeScript strict mode across all packages; ESM (`"type": "module"`, `NodeNext` resolution).
  Relative imports inside TS sources use `.js` extensions.
- Zod is used at all network/process boundaries with `.strict()` objects. Never trust payloads
  from the model, the WebSocket peer, or loopback clients before validation.
- Errors are typed `GatewayError`/`AgentError`-style objects carrying `code` and `httpStatus`/meta;
  API layers map codes to HTTP statuses in one place (`statusForError` in the agent).
- Secrets never go into logs or audit details. Use `@ccp/logging` loggers with context objects;
  redaction is defence in depth, not a reason to log raw secrets.
- Filesystem work on the agent must go through `packages/validation` (`resolveWorkspacePath` and
  the exclusion matcher) and re-check hashes at decision points (proposal, approval, write).
- Long-running operations accept an `AbortSignal`; approvals and child processes are cancelled
  through it.
- Keep the protocol schemas and `docs/PROTOCOL.md` in sync. Bump `PROTOCOL_VERSION` for breaking
  wire changes.
- Prettier: 100 columns, double quotes, semicolons, trailing commas. ESLint flat config allows
  `any` (narrowed at boundaries) and ignores `_`-prefixed unused args.

## 8. Adding a workspace operation or MCP tool

1. Add the operation to `operationSchema` in `packages/protocol/src/index.ts` (strict object).
2. Implement it in `apps/local-agent/src/operations.ts` (and supporting module), with path
   validation, limits and cancellation.
3. Add the tool to `DEFAULT_MCP_TOOLS` in `packages/shared-types`, the allowlist/argument schema
   in `apps/server` (`TOOL_*` maps and `toolArgsSchemas`), the bridge `TOOLS` table in
   `apps/mcp-bridge/src/bridge.ts`, and the schema in `apps/server` `executeTool`.
4. Add unit tests in `apps/local-agent/test` and, where practical, an integration test.
