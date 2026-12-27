# Security Model

The platform is designed for **one owner** using their own Claude account on their own devices.
This document describes assets, trust boundaries, controls and residual risks. It is an engineering
description, not legal advice.

## 1. Data-flow reality check

- **Repository data stays local, but file contents are not confidential from the VPS or Anthropic.**
  When Claude calls `file_read` or `file_search`, the requested contents travel from the local agent
  over TLS to the gateway, through the MCP bridge into the Claude CLI, and on to Anthropic's Claude
  API for inference. Only the files Claude actually asks for (within configured limits) are sent,
  and transcripts on the VPS contain prompts and normalised tool outputs.
- **Prompts and Claude outputs are processed on the VPS and by Anthropic.** Session logs on the VPS
  are plain JSONL files (mode 0600 under a 0700 data directory) retained for 30 days by default.
- **Do not treat the VPS as a secret-free zone.** Anyone with root or the `claudehost` account on
  the VPS can read metadata, transcripts and live file contents passing through memory. Use a
  trusted VPS, firewall it down to SSH + HTTPS, keep the OS patched, and enable disk encryption and
  protected backups where available.
- **Anthropic credentials stay on the VPS.** The Claude CLI authentication (OAuth token or API key)
  lives only in the service account's config, is never sent to the extension or the local agent,
  and must not be copied into logs, the database, or the repository. Use the official
  authentication flow and review Anthropic's current terms for your subscription before use.

## 2. Assets

| Asset                                 | Where it lives                                | Why it matters                                   |
| ------------------------------------- | --------------------------------------------- | ------------------------------------------------ |
| Local source files                    | Client computers                              | Primary confidentiality/integrity target         |
| Claude account credential             | VPS service account config                    | Account takeover / billing                       |
| Device credential (raw)               | Client OS credential store                    | Impersonates a paired device on the gateway      |
| Device credential hash                | VPS SQLite                                    | Offline guessing target (256-bit, infeasible)    |
| Pairing code                          | Owner, briefly                                | One-time bootstrap of a device credential        |
| Session bridge token                  | Session runtime dir on VPS / bridge env       | Authorises MCP tool calls for one session        |
| Agent loopback IPC token              | Agent home + extension host memory            | Could issue control requests / approve approvals |
| Owner admin token (`CCP_OWNER_TOKEN`) | VPS env file, extension memory during prompts | Full admin control of the gateway                |
| Metadata, audit log, transcripts      | VPS data dir                                  | Operational history, potentially sensitive text  |
| Approval integrity (what user sees)   | Extension UI                                  | Last line of defence for writes and task runs    |

## 3. Trust boundaries and assumptions

1. **Client computer is trusted** after pairing. Malware with the user's session can read
   workspace files, approve prompts, and read the local IPC token. The platform does not protect
   against a compromised client.
2. **VPS is trusted for integrity but minimised for data-at-rest.** No repository is cloned or
   stored on the VPS. The gateway never connects inbound to client devices; all agent connections
   are outbound WSS.
3. **Anthropic is trusted for inference.** Data sent to the Claude API is governed by Anthropic's
   terms and the owner's account.
4. **The browser is untrusted.** The local agent's loopback API rejects requests with an `Origin`
   header, enforces the `Host` header and requires a token on every route, so a website open in a
   local browser cannot drive the agent via DNS rebinding or cross-origin requests. The webview
   renders with a nonce-based CSP and DOM-only APIs (no `innerHTML`), and messages from the
   webview are whitelisted in the extension host.
5. **Network attackers are untrusted.** TLS (via reverse proxy) protects credentials, messages and
   file contents in transit; `http://` is only accepted for loopback development URLs.

## 4. Authentication and authorisation controls

### 4.1 Pairing codes

- Generated with 120 bits of randomness (`central-server pairing-code` or admin API), formatted
  for human entry.
- Stored only as a SHA-256 hash with `created_at`, `expires_at` and `consumed_at`; TTL default
  5 minutes (configurable up to 10 minutes; `--ttl` restricted to 10–600 s).
- Consumption is atomic in SQLite (`UPDATE ... WHERE consumed_at IS NULL AND expires_at > now`) and
  single use: a second attempt fails with `INVALID_PAIRING_CODE`.
- `POST /api/pair` is rate limited per client IP (default 10 attempts per 5 minutes), with a bounded
  body (4 KiB) and strict schema. Behind a reverse proxy, `CCP_TRUST_PROXY=1` makes the limiter use
  the first `X-Forwarded-For` address; only enable it when Nginx overwrites the header (the
  bundled Nginx config does).
- Raw pairing codes are never logged or written to audit details. The admin CLI prints the code
  once to the terminal.

### 4.2 Device credentials

- 256-bit random token returned once by `/api/pair` or `/api/auth/login`; only its SHA-256 hash is
  stored on the VPS. Hash comparison is constant-time.
- Devices created by account login carry `devices.user_id`; each WebSocket upgrade and request
  re-checks that the owning account exists and is not disabled, so disabling an account blocks its
  devices immediately in addition to revoking them.
- The local agent stores the raw token in the OS credential store: macOS Keychain (`security` CLI,
  generic password per device ID, passed via stdin) or Windows DPAPI (`ProtectedData`,
  `CurrentUser` scope) depending on `CCP_CREDENTIAL_STORE` (`auto` default, `file` fallback for
  development/tests with mode 0600).
- The agent presents `Authorization: Bearer <credential>` and `X-Device-Id` on the WebSocket
  upgrade. The gateway rejects unknown, malformed and revoked credentials with HTTP 401 before
  upgrading.
- The device ID must match the credential's hash. Only one live WebSocket is kept per device; a new
  connection replaces the old one (close code 4001).
- `device.hello` must be the first message (before it, any other message closes with 4002), its
  `deviceId` must match and its `platform` must match the pairing record.
- The raw credential is never logged, never included in audit details and never stored on the VPS
  after issuance. Rotating a credential (`central-server devices rotate`) invalidates the old one
  immediately for new connections; the running gateway rejects the old hash on the device's next
  message.

### 4.3 Owner admin API

- `/api/admin/*` requires `Authorization: Bearer <CCP_OWNER_TOKEN>`, compared in constant time.
  When `CCP_OWNER_TOKEN` is unset the admin API returns 503 `ADMIN_DISABLED`.
- Intended for loopback/management access only (CLI on the VPS, SSH tunnel, extension admin dialog
  from the owner's machine over HTTPS if explicitly exposed). The bundled Nginx config denies
  `/api/admin/` from the public internet; keep it that way or front it with an additional access
  control (mTLS, VPN). `GET /health` is the only unauthenticated endpoint that returns counts and
  is restricted to loopback in the bundled Nginx config.
- The extension never persists the owner token; it prompts via a password input when an admin
  command (Revoke Device) is invoked and keeps the value only in extension-host memory for the
  request.

### 4.4 Gateway IPC (MCP bridge authentication)

- The gateway listens on a Unix domain socket `<dataDir>/gateway-ipc.sock` created with mode 0600
  (on Windows development, a named pipe `\\.\pipe\central-claude-ipc`). Only the service account
  and local processes can connect.
- Each session start generates a fresh 192-bit `CCP_BRIDGE_TOKEN` and writes it only into that
  session's `session-mcp.json` (0600) passed to Claude via `--mcp-config`.
- `POST /ipc/tool` requires headers `x-session-id` and `x-bridge-token`. The gateway looks up the
  live runtime for that session and compares token hashes in constant time. Tokens for stopped
  sessions, other sessions, or sessions without a live runtime are rejected with
  `BRIDGE_UNAUTHORIZED`. A resumed session gets a new token; old tokens stop working immediately.
- The bridge never accepts tool names or arguments from the network. The gateway validates the
  request body (`tool` must be one of the nine tools, `arguments` is a plain object) and then
  validates tool arguments with per-tool strict Zod schemas.

### 4.5 Local agent loopback API

- Binds `127.0.0.1` only (default port 43110). Every request must present the per-installation
  `x-agent-token` (256-bit random, stored at `<agentHome>/ipc-token` mode 0600), a loopback `Host`
  header matching the listening port, and no `Origin` header. Failures return 401 `UNAUTHORIZED`,
  403 `FORBIDDEN_HOST` / `FORBIDDEN_ORIGIN`.
- The control proxy endpoint accepts only the seven session control message types. Arbitrary
  request types (for example `shell.exec`) are rejected with `INVALID_REQUEST`.
- Approval decisions are accepted only for an approval ID that exists and has not already been
  decided.
- `/api/login` forwards credentials once to the gateway over the configured server URL and never
  writes the password to disk, logs or `agent.json`. `/api/logout` deletes the stored device
  credential and clears the persisted identity.

### 4.6 Accounts and the admin website

- **Passwords:** stored only as salted scrypt hashes (`scrypt$N$r$p$salt$hash`, N=16384, r=8, p=1,
  16-byte random salt, 64-byte key) using Node's `crypto.scryptSync`; verification uses
  `crypto.timingSafeEqual`. Unknown usernames are verified against a fixed dummy hash so response
  timing does not trivially reveal account existence. Passwords must be 10–200 characters and are
  never logged, audited or returned by any API.
- **Usernames:** trimmed, lower-cased and restricted to `^[a-z0-9][a-z0-9._-]{2,31}$`; unique.
- **Device login (`POST /api/auth/login`):** only active accounts succeed; returns a normal device
  credential bound to the account. Rate limited per client IP with the shared login limiter
  (`CCP_LOGIN_RATE_LIMIT` / `CCP_LOGIN_RATE_WINDOW_MS`, default 10 per 5 minutes). Denied attempts
  are audited without the password.
- **Admin website sessions:** random 256-bit token (`ccp_sess_…`), only SHA-256 hash stored in
  `account_sessions` (12 h TTL); cookie `ccp_admin_session` with `HttpOnly; SameSite=Strict;
Path=/admin`, plus `Secure` when the request is HTTPS (direct TLS or `CCP_TRUST_PROXY=1` with
  `X-Forwarded-Proto: https`). Expired sessions and sessions of disabled/non-admin accounts are
  rejected and deleted. Only `admin`-role accounts can sign in or call `/admin/api/*` (except
  status/setup/login/logout).
- **CSRF:** session cookie is `SameSite=Strict` and non-GET requests carrying an `Origin` header
  must match the request `Host` and scheme (`403 FORBIDDEN_ORIGIN` otherwise). All API responses
  are `Cache-Control: no-store`; the SPA uses DOM-only rendering (`textContent`, no `innerHTML`)
  under a strict `default-src 'none'` CSP with self-hosted script/style only.
- **First-admin setup:** `POST /admin/api/setup` works only while zero accounts exist. When
  `CCP_OWNER_TOKEN` is set, the request must include it as `setupToken` (constant-time compare).
  When it is unset, setup is allowed only for a direct loopback request without forwarding
  headers, so requests relayed by Nginx never qualify. Bootstrap is also possible locally with
  `central-server account create <name> --role admin`.
- **Account lifecycle:** disabling an account requires an admin and cannot target yourself or the
  last active admin. It deletes the account's admin web sessions and revokes every device owned by
  the account (which stops their sessions and closes their WebSockets). Enabling does not
  un-revoke devices; the user signs in again on a new device. Password resets sign out all web
  sessions for that account.
- **Direct-IP access:** setting `CCP_HOST=0.0.0.0` and using `http://<server-ip>:3000/admin`
  exposes passwords, cookies and admin data in plain HTTP. Restrict it with firewall allowlists,
  prefer the bundled Nginx TLS vhost or an SSH tunnel, and do not leave it open to the internet.
- **Workspace continuity:** when the same account signs in again and gets a new device identity,
  a `workspace.register` for an existing workspace ID owned by another device of the same account
  transfers ownership to the new device instead of returning `WORKSPACE_CONFLICT`.

## 5. Session isolation and authorisation

- A session belongs to exactly one `deviceId` and one `workspaceId`. Every control request
  (`session.prompt`, `session.resume`, `session.stop`, `session.history`, `session.logs`) loads the
  session and requires `session.deviceId === requesting device`; otherwise `SESSION_NOT_FOUND`.
- MCP execution builds a `SessionContext` on the gateway from the bridge token lookup
  (`sessionId`, `deviceId`, `workspaceId`, `allowedTools`). Before dispatch it re-checks:
  tool is in `allowedTools`; arguments pass strict validation; the session exists and matches
  `deviceId` and `workspaceId`; the workspace exists, is enabled and belongs to the device.
- `workspaceId`, `sessionId` and `deviceId` are **never** taken from model-supplied tool arguments.
  Passing unknown keys fails argument validation (`INVALID_ARGUMENTS`); the bridge schema also
  rejects them client-side.
- Requests are routed only to `session.deviceId`'s live WebSocket. There is no fallback to another
  device; if the owning device is disconnected the operation fails (`DEVICE_DISCONNECTED`).
- Each session has its own Claude CLI process, empty runtime directory, MCP config/token,
  transcript/log path and sequence counter. Stopping a session kills its process group and removes
  its runtime directory.
- **Residual risk:** isolation is at the application layer. Claude CLI processes run under the
  same service account (`claudehost`) and there is no per-session container, chroot or seccomp
  profile. If the real CLI could bypass the `--tools ""` restriction (see
  [Claude CLI verification](#9-claude-cli-integration-verification)), its process could read
  other files readable by `claudehost` (metadata, transcripts). Verify the tool restriction on the
  pinned CLI version before production use, and consider running each session under a stricter OS
  sandbox if your threat model requires it.

## 6. Local workspace security

All filesystem and git operations enforce (see `packages/validation` and
`apps/local-agent/src/filesystem.ts`):

- **Relative paths only.** Empty, overlong, NUL-containing, absolute (`/`, `\\server\share`,
  drive letters, `~`) and traversal (`..`) paths are rejected with `INVALID_PATH`, `ABSOLUTE_PATH`
  or `PATH_TRAVERSAL` before touching the filesystem. Backslashes are normalised so Windows-style
  traversal is caught on every platform.
- **Canonical containment.** The workspace root is `fs.realpath`'d. The candidate's nearest
  existing ancestor is resolved; if it escapes the root the request fails with `SYMLINK_ESCAPE`.
  The final existing path is resolved again and must remain inside the root. Symlinks that point
  elsewhere inside the workspace are followed only if the target is allowed; broken dangling links
  are treated as escape errors. Listings skip symlinks entirely.
- **Special files rejected.** FIFOs, sockets, block/character devices are rejected
  (`SPECIAL_FILE`); reads are only regular files.
- **Exclusions by default.** Sensitive names/patterns are excluded unless the owner changes
  `CCP_AGENT_EXCLUSIONS`: `.env`, `.env.*`, `**/id_rsa`, `**/*.pem`, `**/*.key`, `**/.ssh/**`,
  `**/secrets/**`, `**/credentials*`, `**/token*`, `**/node_modules/**`, `**/.git/objects/**`,
  `**/vendor/**`, `**/dist/**`, `**/build/**`. Patterns are matched against both the requested
  relative path and the real (post-symlink) relative path, and excluded directories are pruned.
  `**/token*` intentionally also excludes innocent files such as `src/tokenizer.ts`; widen
  exclusions deliberately.
- **Size, type and time limits.** File reads default to 1 MiB (`CCP_AGENT_MAX_READ_BYTES`),
  binary detection rejects NUL-containing files (`BINARY_FILE`), searches skip files larger than
  256 KiB, cap results (200) and scanned files (5000), have a 5 s budget, use glob include/exclude
  filters, and never follow symlinks. Directory listings cap depth and entries, and git diff is
  bounded (`maxDiffBytes` 256 KiB, timeout 10 s) with a scrubbed environment.
- **Patch preconditions.** See next section.

## 7. Approval and integrity controls

### 7.1 Patches

1. `file_read` returns the content's SHA-256. `file_propose_patch` requires that `expectedHash`;
   mismatch → `PATCH_CONFLICT`. Each `oldText` must match exactly once unless `replaceAll: true`
   (`EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS`); no-op edits are rejected.
2. The proposal stores the canonical path, base hash, new hash, unified diff and an expiry (30 min).
   It does not modify the file.
3. `file_apply_patch` on the local agent validates workspace ownership, resolves the path again,
   and — **before prompting the user and again immediately before writing** — checks that the
   current file hash equals the proposal's base hash. If the file changed (for example edited
   locally or by another session), the proposal is rejected (`PATCH_CONFLICT`) and marked
   `rejected`; a fresh read/proposal is required.
4. A pending approval is created showing path, unified diff and summary. The operation stays
   blocked (keeping the connection's request open up to the approval timeout plus padding) until
   the user clicks Approve/Deny in the extension or the approval times out (`APPROVAL_TIMEOUT` for
   denial paths; see error codes in [PROTOCOL.md](PROTOCOL.md)). Denial → `APPROVAL_DENIED`,
   nothing written.
5. On approval, the agent writes to a uniquely named temp file in the same directory, fsyncs and
   atomically renames it over the target, returning the new hash. Proposals are single-use;
   re-applying returns `PROPOSAL_ALREADY_USED`. Expired proposals return `PROPOSAL_EXPIRED`.
6. Symlink and exclusion checks apply to patch targets exactly as for reads; patches cannot be
   used to write outside the workspace or to excluded paths.

Residual risk: the user is the final authority on a diff. The approval card shows the exact diff
the agent computed; review it before approving. The gateway/bridge connection carrying the
approval decision is loopback/token protected, and the extension host only forwards validated
webview clicks.

### 7.2 Tasks

- The task allowlist is per workspace, persisted locally in `workspaces.json`, seeded with safe
  defaults (`git status`, `git diff`, test/build commands for common ecosystems). There is no
  generic shell tool and no way for the model to define a command, binary, or working directory.
- `task_run_approved` accepts only `taskId` and optional `args`. Unknown IDs fail
  `TASK_NOT_ALLOWED`. Fixed args come from the allowlist; extra args are rejected
  (`TASK_ARGS_NOT_ALLOWED`) unless the task definition sets `allowExtraArgs: true` (none of the
  defaults do). Args containing NUL bytes are rejected.
- Every run requires explicit local user approval showing the executable, fixed args, cwd and
  side-effect description. Denial → `APPROVAL_DENIED`.
- Child processes get a scrubbed environment (`PATH`, `HOME`, locale, temp dirs only — no
  `CCP_*`, `ANTHROPIC_*`, or cloud credentials) with `GIT_TERMINAL_PROMPT=0`, run in their own
  process group with output caps (256 KiB per stream) and timeout; on timeout the whole group is
  killed. Tasks flagged `mayModifyFiles` are labelled as such in the approval prompt.
- The task timeout enforced by the local agent is the task definition's `timeoutMs`. The gateway's
  tool-level budget is `approvalTimeoutMs + taskRunMaxMs`; if the gateway times out first, it sends
  `agent.cancel`, which aborts the operation and kills the process group.

Residual risk: an approved task runs arbitrary code from the project's own test/build scripts
that the user chose to approve; that is inherent to running tests/builds. Only add tasks to a
workspace's allowlist that you trust.

## 8. Transport, revocation and reliability

- **Transport:** WSS through Nginx TLS termination; the agent refuses non-loopback `http://` URLs
  and validates the URL (no embedded credentials, query or fragment). Certificate verification
  uses Node's default trust store. `CCP_AGENT_TLS_INSECURE` exists only for development with
  self-signed certs and must not be used in production. `CCP_ALLOW_INSECURE_HTTP=true` on the
  local agent permits `http://` server URLs such as `http://<server-ip>:3000`; it is intended only
  for direct-IP admin-site testing on trusted networks and sends credentials and traffic
  unencrypted.
- **Heartbeats:** agent heartbeat every 25 s by default; after 3 missed heartbeats the gateway
  closes the connection (code 4004) and rejects pending requests with `DEVICE_DISCONNECTED`.
  Timed-out agent requests trigger `agent.cancel` (correlation ID = request ID).
- **Reconnect / no replay:** the agent reconnects with exponential backoff and jitter. After a
  reconnect the gateway does not resend old session events, does not resolve old control requests,
  and the agent does not re-execute or replay in-flight operations. Pending operations fail fast
  (`DEVICE_DISCONNECTED`) and must be retried explicitly by the user/model. Late responses are
  dropped via correlation ID checks. The agent keeps a small bounded cache of recent responses to
  avoid duplicate execution if the same request ID is re-delivered during the same connection.
- **Revocation:** `central-server devices revoke <deviceId>` (CLI) or
  `POST /api/admin/devices/:id/revoke` sets `revoked_at`. In-process (`Gateway.revokeDevice` /
  admin API) revocation: marks the device revoked, audits, rejects all pending requests, sends
  `device.revoked` to the socket and closes it with code 4003, stops all sessions for the device,
  and refuses new upgrades/messages. The agent on `device.revoked` stops reconnecting, deletes its
  stored credential, clears its identity and shows unpaired state. Because the CLI variant is a
  separate process writing to SQLite, a running gateway notices it on the device's next message or
  upgrade (and via the new-connection hash check), so the CLI path is effective for any new
  operation and within the heartbeat window for idle sockets. Use the admin API / extension
  command when immediate socket closure is required.
- **Connection replacement:** a second valid login for a device closes the old socket (4001) and
  does not migrate pending requests; the agent treats `4001` as replaced and reconnects with
  backoff unless revoked, which yields deterministic single-agent behaviour.

## 9. Claude CLI integration verification

The real Claude Code CLI was not available in the build environment; integration tests exercise
the mock runner, the MCP bridge, IPC, agent and gateway. Before production use, on the VPS:

1. Install the official CLI and authenticate with the supported owner flow as `claudehost`.
2. Run `deployment/scripts/verify-claude-cli.sh` (checks that `--print`, `--verbose`,
   `--input-format`, `--output-format`, `--strict-mcp-config`, `--mcp-config`, `--allowedTools` and
   `--tools` appear in `claude --help`). If `--tools` is unavailable or behaves differently,
   either remove it (`CCP_CLAUDE_DISABLE_BUILTIN_TOOLS=false`) and confirm via the CLI's own
   permission settings that built-in tools are denied, or set `CCP_CLAUDE_EXTRA_ARGS` to the
   flags supported by your pinned version.
3. Create a session in VS Code and confirm: the CLI starts in the empty session directory, uses
   only `mcp__local-workspace__*` tools, can read a file through the bridge, and cannot run Bash
   or read VPS files outside the MCP tools.
4. Confirm stream-json input/output event shapes are parsed as expected (assistant text,
   `tool_use`, `tool_result`, `result`). Unknown lines are ignored safely but would reduce
   visibility.
5. Confirm usage reporting: run one prompt and check the admin website's recent usage event. If
   it shows `claude-result` or `claude-assistant`, compare token counts and `total_cost_usd` with
   the CLI output; if it shows `estimated`, the CLI build did not expose `usage` on the parsed
   events and token figures are rough approximations (cost is left blank).
6. Pin the verified CLI version and re-run these checks on every CLI upgrade.

## 10. Logging, redaction, retention and audit

- All components log structured JSON lines via `@ccp/logging`. The logger recursively redacts
  values under keys matching `token|secret|password|passwd|credential|authorization|cookie|api[_-]?key|private[_-]?key|oauth|bearer`
  and scrubs common secret value patterns (`Bearer ...`, `sk-...`, `ccp_...`, `gh[pousr]_...`),
  bounds depth, key counts and string lengths, and never throws.
- Operational code never passes raw credentials, pairing codes, bridge tokens or owner tokens to
  the logger or audit details. Tests assert logs/audit do not contain these values.
  Redaction is defence in depth, not a licence to log secrets.
- Gateway/session logs go to stdout/journald; agent logs go to stdout and `<agentHome>/agent.log`
  (rotated at 5 MiB to `.1`).
- Audit events in SQLite capture pairing code creation/consumption (including denied attempts),
  device connect/disconnect/hello errors, account setup/login/create/disable/enable/password
  reset/logout, admin website login/logout/device revoke, workspace registration, session
  lifecycle, MCP tool outcomes (allowed/denied/failed with duration and error code), session
  prompts and retention purges. Audit retention default 90 days, transcripts 30 days
  (`CCP_TRANSCRIPT_RETENTION_DAYS`, `CCP_AUDIT_RETENTION_DAYS`). Expired admin web sessions and
  usage events older than the audit retention window are purged by the same retention sweep.
- Usage events store only token counts, model name, cost and IDs — never prompt or response text.
  Prompt/response text still exists in session transcripts/logs subject to the transcript
  retention window.
- Retention never deletes logs of sessions with a live runtime. Logs of expired sessions are
  removed while the session metadata row is kept (marked stopped) for audit continuity.

## 11. Known gaps and hardening backlog

- Real CLI flags/stream format unverified here (Section 9).
- No per-session OS sandbox/container; all sessions share the `claudehost` account.
- No signed agent installers, auto-update mechanism, or VSIX publishing pipeline.
- No encryption at rest for SQLite/logs (rely on disk encryption; SQLite WAL/SHM files inherit
  directory permissions).
- No e2e VS Code UI automation or Windows-host test run in this environment; verify both platforms.
- The Nginx config does not include a sample certificate; use certbot/your CA and review before
  exposing. The owner API (`/api/admin/`) is blocked externally by Nginx; the admin website
  (`/admin`) is exposed with TLS and relies on account login, so keep `CCP_OWNER_TOKEN` set to
  require it for first-admin setup. Do not remove the `/api/admin/` block without adding
  network-layer protection.
- Denial-of-service: pairing is rate limited and messages bounded, but a paired device can still
  open many sessions until host resources are exhausted. Size the VPS and monitor. Per-device
  session caps could be added in `SessionManager.createSession`.
- Account brute-force protection is an in-memory per-IP window limiter (plus Nginx `limit_req`
  for the login endpoint); there is no account lockout, MFA, email verification or password
  recovery flow. Admins reset passwords through the admin site/CLI.
- Usage figures are only as accurate as Claude CLI stream-json `usage`/`total_cost_usd` fields
  (unverified against a live CLI here); imported/estimate turns are flagged `estimated` and have
  no cost. Prompt-level attribution is per completed turn, not per tool call.
- The admin website over direct-IP HTTP is unencrypted; use TLS or an SSH tunnel in production.
