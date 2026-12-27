# Architecture

This document describes how the Central Claude Platform is put together and where data lives and
moves. The authoritative build specification is the project brief; this file reflects the
implementation in this repository.

## 1. Goals and non-goals

Goals:

- One owner administers one centrally hosted Claude Code installation on a VPS for several people
  and their computers (macOS and Windows) using server accounts.
- Source code stays on the client computers. No repository is cloned or permanently copied to the
  VPS, and the VPS never opens inbound connections to client machines.
- Claude can only request local workspace operations through a session-scoped MCP bridge, with
  strict path confinement and explicit user approval for patches and tasks.
- Per-session isolation of process, runtime directory, bridge credential, transcript and context;
  per-account attribution of devices, sessions and Claude token usage; an admin website for
  managing accounts and reviewing usage.
- Single-use, short-lived pairing codes; hashed device credentials and admin session tokens on the
  VPS; immediate device revocation; no automatic replay after reconnect.
- Structured logs and audit events that do not leak credentials.

Non-goals (v1): multi-tenant isolation (accounts are an access/attribution boundary over one VPS
and one Claude CLI login owned by the server owner; there is no per-account OS sandbox or separate
Claude subscription), self-service signup or billing, git push or remote repository management,
arbitrary command execution, and per-session OS sandboxing.

## 2. Component overview

```text
Client computer (macOS / Windows)                         VPS (single owner)                 Anthropic
┌────────────────────────────────────────────┐   ┌────────────────────────────────┐   ┌────────────┐
│ VS Code extension                          │   │ Gateway (central-server)       │   │ Claude API │
│  - account sign-in card + pairing fallback │   │  - admin website /admin + API  │   │ (inference │
│  - webview UI (DOM only, nonce CSP)        │   │  - accounts, device login API  │   │ + Claude  │
│  - controller, commands, approval cards    │   │  - HTTP owner/pairing API      │   │  Code API) │
│  - loopback HTTP + SSE to local agent      │   │  - WSS /ws endpoint            │   │            │
│                                            │   │  - session manager + usage     │   └─────▲──────┘
│ Local agent (central-agent)                │   │  - Claude CLI runner per session│        │ HTTPS
│  - account login/sign-out, credential store│   │  - SQLite metadata + usage     │        │
│  - workspace registry (canonical paths)    │   │  - JSONL transcripts/logs      │        │
│  - path-confined FS read/list/search       │   │  - retention sweep             │        │
│  - patch proposal / atomic apply           │◄──┼─► MCP bridge (child of Claude) │   Per-session Claude Code CLI
│  - allowlisted task runner                 │WSS│    - stdio MCP server          │◄──►│ (own process, own cwd,
│  - local approval prompts + timeout        │   │    - forwards tool calls over  │    │  own MCP config)
│  - credential store (Keychain/DPAPI/file)  │   │      authenticated local IPC   │    └────────────┘
└────────────────────────────────────────────┘   └────────────────────────────────┘
             outbound connection only                       no inbound to client
```

- **Local agent** (`apps/local-agent`) is the only component that touches client files. It
  maintains a registry of local workspace folders, signs in to a server account (exchanging the
  password once for a stored, revocable device credential) and connects outbound to the gateway
  over WSS.
- **Gateway** (`apps/server`) authenticates devices, accounts and the owner, serves the admin
  website, stores metadata and usage, manages session lifecycle, spawns one Claude CLI process per
  session, and routes MCP tool requests to the owning device's agent.
- **MCP bridge** (`apps/mcp-bridge`) is a stdio MCP server started by Claude CLI for each session.
  It exposes the nine workspace tools and forwards every call to the gateway over an authenticated
  local IPC channel. It never reads local files itself and never accepts workspace/device identity
  from model arguments.
- **VS Code extension** (`apps/vscode-extension`) is the user interface. It talks only to the
  local agent's loopback API (authenticated with a per-installation token). Session control
  messages are proxied by the local agent over its gateway WebSocket; live session events come
  back over the same connection and are fanned out to the extension via Server-Sent Events.
- **Shared packages**: `packages/protocol` (wire schemas and correlation rules),
  `packages/shared-types` (domain types, defaults), `packages/validation` (path safety and
  exclusions), `packages/logging` (structured JSON logs with redaction).

## 3. Data flow

### 3.1 Account sign-in (preferred) or pairing

1. An admin creates accounts in the `/admin` website (or `central-server account create`). The
   first admin is created by the website setup form (requires `CCP_OWNER_TOKEN` when configured,
   otherwise direct loopback only) or the CLI.
2. In VS Code the user enters server URL, username, password and an optional device name. The
   extension calls the local agent's loopback `POST /api/login`; the agent posts them once to the
   gateway `POST /api/auth/login` with its platform and version, and never persists the password.
3. The gateway rate-limits attempts per client IP, checks the scrypt password hash and account
   status, creates a device row owned by the account (`devices.user_id`) with a random 256-bit
   credential's SHA-256 hash, updates `last_login_at`, writes audit events (never the password or
   credential) and returns `{deviceId, credential, serverTime, account}` once.
4. The agent stores the credential in the OS credential store, persists the public account
   profile in `agent.json`, emits `login`/`snapshot` events and connects to `wss://host/ws` with
   `Authorization: Bearer <credential>` and `X-Device-Id: <deviceId>`.
5. **Pairing fallback:** the owner can still issue a single-use pairing code
   (`central-server pairing-code` or `POST /api/admin/pairing-codes` with the owner bearer token;
   default TTL 5 minutes, max 10 minutes). The agent `pair` command or `POST /api/pair` sends
   `{code, displayName, platform, agentVersion}` to `POST /api/pair`; the gateway consumes the
   code hash atomically, creates an unowned device row (`user_id` NULL) and returns
   `{deviceId, credential, serverTime}`. Legacy pairing-code devices remain supported but have no
   account attribution for usage.
6. **Signing out** (`POST /api/logout` on the agent, or VS Code "Sign out") disconnects, deletes
   the stored device credential, clears identity/account state and persists the cleared state. The
   server-side device row remains until revoked or signed in again; signing in again with the same
   account and registering the same workspace transfers the workspace registration to the new
   device ID.

### 3.2 Prompt and MCP tool call

1. User selects a workspace and creates a session in VS Code. The extension sends
   `session.create` to the local agent IPC; the agent forwards it over its authenticated WSS as a
   correlated control message.
2. Gateway validates device/workspace ownership, creates a `Session` row, a runtime directory
   `<dataDir>/sessions/<sessionId>/` (mode 0700) containing `session-mcp.json` (mode 0600) with a
   fresh 192-bit bridge token, and spawns the Claude CLI process with `cwd` set to that empty
   runtime directory. State: `creating` → `waiting_for_agent` (if agent offline) or `idle`.
3. User prompt: `session.prompt` (extension → agent IPC → WSS control). Gateway writes a
   `user_prompt` entry to the session log and writes a stream-json user message to Claude's stdin.
   State: `running`.
4. Claude emits stream-json events on stdout; the gateway normalises each line and streams
   `session.event` / `session.status` messages over WSS to the agent, which pushes them to SSE
   subscribers (the extension). Normalised events are appended to the session transcript.
5. When Claude calls an MCP tool, the bridge sends `POST /ipc/tool` to the gateway's Unix socket
   (or Windows named pipe) with `x-session-id` and `x-bridge-token` headers and `{tool, arguments}`.
6. Gateway authenticates the bridge token against the live session runtime, looks up the session's
   `SessionContext` (`sessionId`, `deviceId`, `workspaceId`, `allowedTools`), validates tool
   arguments with strict Zod schemas (rejecting unknown fields such as `workspaceId` or
   `deviceId`), re-checks the session/workspace in SQLite, and builds the operation using only
   server-side context.
7. Gateway sends a correlated `agent.request` over WSS to the owning device's agent (never another
   device). The agent executes the operation locally, replies `agent.response` with the same
   correlation ID, and the gateway returns the result to the bridge.
8. For `file_apply_patch` and `task_run_approved`, the local agent creates a pending approval and
   blocks the operation until the user approves or denies it in the extension (or it times out).
   Only after approval does the agent re-check hashes and atomically write the file, or spawn the
   allowlisted task.

### 3.3 Where data exists

| Data                                                      | Location                                | Protection                                              |
| --------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------- |
| Source repository                                         | Client computer only                    | OS file permissions; never uploaded wholesale           |
| File contents requested by Claude                         | In memory on VPS + sent to Anthropic    | TLS in transit, process memory; not persisted raw       |
| Prompt text                                               | VPS session log (JSONL) + Anthropic     | Data dir 0700, files 0600, retention 30 days            |
| Normalised Claude events/tool calls                       | VPS session log (JSONL)                 | Same as above                                           |
| Device credential (raw)                                   | Client OS credential store only         | Keychain / DPAPI / file (0600)                          |
| Device credential hash                                    | VPS SQLite                              | SHA-256 hash, compared in constant time                 |
| Pairing code (raw)                                        | Shown once to owner                     | Only SHA-256 hash stored, short TTL, single use         |
| Session MCP bridge token (raw)                            | Session dir `session-mcp.json` on VPS   | 0600 file, 0700 dir, lives only while session runs      |
| Agent loopback IPC token                                  | Agent home `ipc-token`, extension reads | 0600 file, 64 hex chars                                 |
| Owner admin token                                         | `CCP_OWNER_TOKEN` env in service file   | 0640 root:claudehost; `/api/admin/` not internet-facing |
| Account password hash                                     | VPS SQLite `accounts.password_hash`     | scrypt hash + random salt, never returned by APIs       |
| Admin website session token (raw)                         | Browser cookie `ccp_admin_session`      | HttpOnly, SameSite=Strict, Path=/admin, Secure on HTTPS |
| Admin website session token (hash)                        | VPS SQLite `account_sessions`           | SHA-256, 12 h TTL, purged by retention                  |
| Usage events (tokens, model, cost, IDs)                   | VPS SQLite `usage_events`               | No prompt/response text; retained with audit window     |
| Metadata (accounts, devices, workspaces, sessions, audit) | VPS SQLite `metadata.sqlite`            | Data dir 0700, WAL mode                                 |

**Important:** file contents, prompts and Claude's outputs transit the VPS and are processed by
Anthropic's Claude API. "Local workspace" does not mean end-to-end encryption or confidential
computing. See [SECURITY.md](SECURITY.md).

## 4. Core data model

All IDs are UUID v4 unless noted; all timestamps are UTC ISO-8601 strings.

- **Account**: `id`, `username` (lower-case, unique), `displayName`, `role` (`admin` | `user`),
  `passwordHash` (scrypt), `createdAt`, `updatedAt`, `disabledAt`, `lastLoginAt`.
- **AccountSession**: `tokenHash` (SHA-256 of the cookie token, PK), `accountId`, `createdAt`,
  `expiresAt`, `lastSeenAt` (admin website sessions; 12 h TTL).
- **UsageEvent**: `id`, `accountId` (nullable for unowned legacy devices), `deviceId`, `sessionId`,
  `createdAt`, `model`, `inputTokens`, `outputTokens`, `cacheCreationTokens`, `cacheReadTokens`,
  `costUsd` (nullable), `estimated` (boolean), `source` (`claude-result` | `claude-assistant` |
  `estimated`). One row per completed Claude turn.
- **Device**: `id`, `displayName`, `platform` (`macos` | `windows`), `createdAt`, `lastSeenAt`,
  `revokedAt`, `credentialHash`, `agentVersion`, `userId` (nullable; owning account).
- **Workspace**: `id` (generated by the local agent), `deviceId`, `displayName`,
  `canonicalLocalPath` (real path on the client), `createdAt`, `lastSeenAt`, `enabled`. Unregistering
  sets `enabled = 0` and cancels pending requests for that workspace; it does not delete history.
- **Session**: `id`, `deviceId`, `workspaceId`, `title`, `state`, `createdAt`, `updatedAt`,
  `processId`, `logPath`, `lastError`.
- **Audit event**: `id`, `timestamp`, `actorType` (`owner` | `device` | `account` | `system`),
  `actorId`, `action`, `resourceType`, `resourceId`, `outcome` (`allowed` | `denied` | `failed`),
  `details`.
- **Local-only agent state** (`~/.central-claude-agent`): `agent.json` (server URL, device ID,
  device name, public account profile), `ipc-token`, `credentials/<deviceId>.credential` (file
  store fallback), `workspaces.json` (canonical path, display name, per-workspace task allowlist),
  `agent.log`. Patch proposals and pending approvals live in memory only. The account password is
  never stored by the agent.

### 4.1 Session states

```text
creating ──► idle ──► running ──► idle        (prompt cycle)
   │           │          │
   │           ├──────────┴──► stopping ──► stopped
   │           └──────────────► failed       (process error / unexpected exit)
   └─► waiting_for_agent ──(agent connects)──► creating (resumes start)
```

- `session.create` requires the owning device to be connected. If the agent disconnects later the
  Claude process is kept alive; new prompts fail with `AGENT_NOT_CONNECTED` until it reconnects.
- `session.stop` terminates the process group (SIGTERM, then SIGKILL after 5 s), deletes the
  runtime directory (including the bridge token and MCP config) and marks the session `stopped`.
- `session.resume` on a `stopped`/`failed` session starts a fresh process with a new bridge token
  in the same session identity, so the transcript continues with increasing sequence numbers.
- Unexpected process exit marks the session `failed` with `lastError` and emits a session event.
- On shutdown the gateway stops all runners and cleans runtime directories. A hard crash leaves
  runtime dirs behind; they are inert because bridge tokens are only accepted for live runtimes,
  and the deterministic runtime path is overwritten on the next resume.

### 4.2 Sequence numbers and history

Each session runtime keeps an in-memory counter `seq` for `session.event` messages; the gateway
includes it in `session.event.payload.seq`. Persisted history entries (`user_prompt`, `event`,
`lifecycle`) also carry a numeric `seq`. History survives resume and is returned in chronological
order (optional `limit` returns the last N entries). Sequence numbers are not replayed to clients
on reconnect; `session.history` is an explicit read.

## 5. Local agent internals

- **Identity/login**: `pair()` and `login()` share identity adoption (persist server URL, device
  ID, device name, optional public account profile to `agent.json`; store the device credential in
  the OS credential store; reconnect). `logout()` and revocation handling (`device.revoked`) drop
  the connection, delete the stored credential, clear identity/account state and emit `snapshot`.
- **Workspace registry** (`workspace.ts`): canonicalises folders with `fs.realpath`, rejects
  non-directories, deduplicates by canonical path, persists `workspaces.json` in the agent home.
  Each workspace carries an allowlisted task list seeded from `DEFAULT_TASKS`: `git-status`,
  `git-diff`, `npm-test`, `npm-run-build`, `pnpm-test`, `pnpm-build`, `dotnet-test`, `pytest`.
  Default tasks do not allow extra arguments; only tasks explicitly flagged `allowExtraArgs` accept
  them.
- **Filesystem operations** (`filesystem.ts` + `packages/validation`): every path must be a
  non-empty relative path; absolute paths, drive paths, UNC paths, `~`, NUL bytes and `..`
  traversal are rejected. The resolved canonical path (including symlink targets) must stay
  inside the canonical workspace root. Symlinks in listings are skipped; symlinks that resolve
  outside are rejected with `SYMLINK_ESCAPE`; special files (FIFOs, sockets, devices) are rejected.
  Default exclusions cover `.env`, `.env.*`, `**/id_rsa`, `**/*.pem`, `**/*.key`, `**/.ssh/**`,
  `**/secrets/**`, `**/credentials*`, `**/token*`, `**/node_modules/**`, `**/.git/objects/**`,
  `**/vendor/**`, `**/dist/**`, `**/build/**`; patterns are matched against both pre- and
  post-realpath relative paths and configurable through `CCP_AGENT_EXCLUSIONS`. Reads and searches
  enforce size limits, binary detection and time/result budgets.
- **Git operations** (`git.ts`): `git status --porcelain=v1 -z` and a bounded `git diff` with a
  scrubbed environment, explicit `--` path separators, timeout and output size cap. Missing git or
  non-repositories return `NOT_A_GIT_REPOSITORY`.
- **Patches** (`patch.ts`): `file.proposePatch` requires the caller's `expectedHash` to equal the
  current SHA-256 of the target, applies exact-text edits in memory (`oldText` must occur exactly
  once unless `replaceAll`), rejects no-op edits, computes a unified diff and stores a proposal
  with a TTL (30 min default) and base/new hashes. `file.applyPatch` creates a pending approval;
  after approval the agent re-validates the path, re-reads the file, requires its hash to still
  equal the proposal's base hash (otherwise `PATCH_CONFLICT`, proposal marked rejected), writes a
  temp file in the same directory, fsyncs and renames atomically. Proposals are single-use.
- **Tasks** (`task-runner.ts`): only task IDs in the workspace allowlist are accepted; the
  command and fixed args come from the allowlist, never from the model. Extra args are rejected
  unless the task allows them; NUL bytes are rejected. Execution requires a pending approval.
  Environment is scrubbed (no `CCP_*`, no API keys). The child runs in the workspace directory in
  its own process group, output is capped (default 256 KiB per stream, with truncation flags), and
  timeouts kill the whole group. `task.run` sets `GIT_TERMINAL_PROMPT=0` so git tasks cannot hang
  on credential prompts.
- **Approvals** (`approvals.ts`): one pending decision per operation, TTL from
  `CCP_AGENT_APPROVAL_TIMEOUT_MS` (default 300 s). Approve/deny/cancel/timeout transitions are
  terminal and idempotency-checked (`APPROVAL_ALREADY_DECIDED`). Cancelling an operation via
  `agent.cancel` aborts its pending approval.
- **Connection** (`connection.ts`): outbound WSS with bearer credential and device ID,
  `device.hello`/`server.welcome` handshake, heartbeats, exponential backoff with jitter
  (500 ms → 30 s, 20% jitter), a bounded response cache for the last operation results, control
  request correlation with timeouts, and `device.revoked` handling that stops reconnecting, wipes
  the stored credential and clears identity. It never automatically retries an operation after a
  reconnect.
- **Loopback IPC** (`ipc.ts`): binds `127.0.0.1` (default port 43110, or an ephemeral port with
  `--port 0`). Every request must carry the per-installation `x-agent-token`, a `Host` header of
  `127.0.0.1:<port>` / `localhost:<port>` and no `Origin` header (defence against browser-based
  cross-origin calls / DNS rebinding). See [PROTOCOL.md](PROTOCOL.md) for routes.

## 6. Gateway internals

- **HTTP server**: public `GET /health`, `POST /api/pair`, `POST /api/auth/login`; the admin
  website at `/admin` (+ `/admin/api/*` JSON endpoints; see [PROTOCOL.md](PROTOCOL.md) section
  2.3); owner-protected
  `/api/admin/*` (pairing codes, devices, revoke, audit, retention run, sessions); WebSocket
  upgrade at `/ws`. Account/admin-site routing lives in `gateway/account-routes.ts` with static
  SPA assets from `admin-web.ts` (no inline script/style, strict CSP). Request bodies are
  size-limited; JSON parsing errors map to `INVALID_JSON`.
- **WebSocket**: `ws` server with `maxPayload = CCP_MAX_MESSAGE_BYTES` (1 MiB default), no
  compression. Upgrade requires a valid, non-revoked device credential whose owning account (if
  any) is active. Before `device.hello` a
  connection must identify itself within `HELLO_TIMEOUT_MS`; the hello platform must match the
  pairing record. Only one live WebSocket per device: the newest connection replaces the old one
  (close code 4001). This is why extension-facing control goes through the local agent rather than
  a second device WebSocket.
- **Connection registry**: maps devices to live connections, sends `agent.request` with a UUID
  correlation ID, enforces per-device pending request limits (`CCP_MAX_PENDING_PER_DEVICE`, default
  64), times requests out (sending `agent.cancel` with `reason: "timeout"`), rejects pending
  requests on disconnect/workspace unregister/revocation, and drops responses with unknown or late
  correlation IDs.
- **Heartbeats**: the gateway checks missed heartbeats against the negotiated interval
  (`CCP_HEARTBEAT_INTERVAL_MS`, default 25 s; threshold `CCP_MISSED_HEARTBEAT_THRESHOLD`, default 3) and closes stale connections. The agent sends heartbeats at the interval from
  `server.welcome`.
- **Session manager** (`sessions/manager.ts`): session CRUD and state transitions, Claude runner
  factory (real CLI or mock), runtime directory/MCP config lifecycle, transcript/log append,
  event/status broadcasts, per-turn usage capture (`usage_events` attributed via
  `device.userId`, falling back to flagged estimates when the CLI omits usage), and retention
  sweeps.
- **Admin website** (`admin-web.ts` + `gateway/account-routes.ts`): self-contained vanilla SPA
  (accounts list/create, disable/enable, password reset, device revoke, usage dashboard) and its
  cookie-authenticated JSON API, plus `POST /api/auth/login` for device sign-in. Password hashing
  and session-token helpers live in `auth.ts`; account/usage queries in `db.ts`.
- **Runners** (`sessions/runner.ts`): `ClaudeCliRunner` spawns `CCP_CLAUDE_BIN` (default
  `claude`) with an allowlisted environment, parses stdout line-by-line as stream-json, logs
  stderr lines, and kills the whole process group on stop. `MockClaudeRunner` is selected with
  `CCP_CLAUDE_MOCK=1` and is used by the integration tests.
- **Metadata store** (`db.ts`): `node:sqlite` `DatabaseSync`, WAL mode, foreign keys, tables
  `devices`, `pairing_codes`, `workspaces`, `sessions`, `audit_events`, `accounts`,
  `account_sessions`, `usage_events`. Migrations are additive and idempotent at open (existing
  v1.0 databases gain `devices.user_id` via `ALTER TABLE` plus the new tables); tests may use
  `:memory:`.
- **Retention**: periodic sweep (`CCP_RETENTION_SWEEP_MS`, default hourly) plus startup sweep:
  deletes transcript/log files for non-active sessions older than `CCP_TRANSCRIPT_RETENTION_DAYS`
  (default 30), audit rows and usage events older than `CCP_AUDIT_RETENTION_DAYS` (default 90),
  expired pairing codes, and expired admin website sessions. `central-server retention run`
  performs the same sweep manually.

## 7. MCP bridge and tools

The bridge (`apps/mcp-bridge`) is a Node ESM process started over stdio by Claude CLI using the
official `@modelcontextprotocol/sdk`. Its environment (`CCP_SESSION_ID`, `CCP_BRIDGE_TOKEN`,
`CCP_IPC_SOCKET`) comes only from the server-written `session-mcp.json`; the bridge sends each
tool call to the gateway over the IPC socket with a bounded timeout and returns either the result
JSON or a structured error `{code, message, details}`.

Tools: `workspace_info`, `workspace_list_files`, `file_read`, `file_search`, `git_status`,
`git_diff`, `file_propose_patch`, `file_apply_patch`, `task_run_approved`. The bridge declares
annotations (`readOnlyHint` / `destructiveHint`) for UI display. Model-facing argument schemas are
strict objects that never include `sessionId`, `deviceId` or `workspaceId`; attempting to pass
them is rejected by the gateway's `INVALID_ARGUMENTS` validation (and extra keys are rejected by
the bridge before sending).

## 8. VS Code extension

- One activity-bar container and a webview view (`centralClaude.chatView`) rendered by
  `media/main.js` using DOM creation only, strict CSP with a per-load nonce, no inline scripts and
  no remote content. Tabs: Chat (session list, transcript, tool activity, approval cards with
  unified diff and Approve/Deny buttons, composer, stop/resume) and Workspaces (list, register,
  unregister).
- When the device is not signed in, the view shows a **Sign in** card (server URL, username,
  password, optional device name) with a "Pair with a one-time code" fallback. The header shows
  the device name, connection badge, `Signed in as <display name> (@username)` for account
  sessions, and Connect/Disconnect/Sign out (or Re-pair for legacy devices) actions. The password
  lives only in webview memory, is cleared after a successful sign-in, and is sent only to the
  local agent's loopback `/api/login`.
- Messages from the webview are validated in the extension host (`handleWebviewMessage`): only a
  fixed set of actions (`ready`, `refresh`, `connect`, `disconnect`, `login`, `logout`,
  `pairDevice`, `registerWorkspace`, `unregisterWorkspace`, `selectWorkspace`, `newSession`,
  `selectSession`, `resumeSession`, `stopSession`, `sendPrompt`, `decideApproval`,
  `dismissMessage`) are accepted; fields are type/length checked and arbitrary
  filesystem/shell requests are ignored.
- The extension host talks to the local agent over loopback HTTP with the `x-agent-token` read
  from `<agentHome>/ipc-token`, subscribes to `/api/events` SSE, and mirrors snapshots into the
  webview. Admin commands (revoke device) prompt for the owner token in a modal password input and
  call the gateway admin API directly from the extension host; the token is never persisted.

See [PROTOCOL.md](PROTOCOL.md) for exact endpoints, and [SECURITY.md](SECURITY.md) for the threat
model and known limitations.
