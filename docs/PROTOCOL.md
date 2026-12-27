# Protocol Reference

This document describes every interface between the platform's components:

1. Device WebSocket protocol (local agent ⇄ gateway)
2. Gateway HTTP API (pairing, health, owner admin)
3. Gateway IPC socket (MCP bridge ⇄ gateway)
4. Local agent loopback HTTP API (VS Code extension / CLI ⇄ local agent)
5. MCP tools exposed to Claude
6. Claude CLI invocation and stream-json normalisation

Implemented TypeScript schemas live in `packages/protocol/src/index.ts` and are the source of truth
if this document and the code disagree.

## 1. Device WebSocket protocol (version 1)

Endpoint: `GET /ws` (WebSocket upgrade) on the gateway, TLS via the reverse proxy in production
(`wss://`).

### 1.1 Upgrade authentication

Required request headers:

| Header          | Value                                  |
| --------------- | -------------------------------------- |
| `Authorization` | `Bearer <device credential>` (256-bit) |
| `X-Device-Id`   | UUID of the paired device              |

The gateway hashes the presented credential with SHA-256 and compares it in constant time with the
stored hash for that device ID. Missing/malformed headers, unknown devices, wrong credentials and
revoked devices are rejected during the upgrade with HTTP `401` and never reach a WebSocket
session. The server sets `maxPayload = CCP_MAX_MESSAGE_BYTES` (default 1 MiB), disables per-message
deflate, and rejects binary frames.

Only one WebSocket is live per device. A new authenticated connection replaces the previous one,
which is closed with code `4001` ("replaced by new connection").

### 1.2 Envelope

Every text frame is a JSON object:

```json
{
  "protocolVersion": 1,
  "messageId": "uuid-v4",
  "correlationId": "uuid-v4",
  "type": "session.prompt",
  "sentAt": "2026-01-01T00:00:00.000Z",
  "payload": { "sessionId": "…", "text": "…" }
}
```

All schemas are **strict** (unknown properties fail validation). Messages over `CCP_MAX_MESSAGE_BYTES`
are rejected at the WebSocket layer (close code `1009`); frames up to the limit that are not valid
JSON or fail schema validation produce a `server.error` with `code: "INVALID_MESSAGE"`. Binary
frames produce `server.error` `INVALID_MESSAGE`.

`correlationId` is mandatory for the message types below; a missing one produces
`server.error` `INVALID_MESSAGE`. Responses always echo the request's `correlationId`, which is
the only routing key.

- Client → server correlated types: `agent.response`, `agent.operationProgress`, `session.create`,
  `session.list`, `session.resume`, `session.stop`, `session.prompt`, `session.history`,
  `session.logs`.
- Server → client correlated types: `agent.request`, `agent.cancel`, `control.response`.

### 1.3 Session lifecycle (order of messages)

1. Client connects and immediately sends `device.hello`. Any other message before `device.hello`
   closes the socket with code `4002`. If no valid hello arrives within the hello timeout the
   socket is closed.
2. Server validates that `payload.deviceId` matches the connection and that `payload.platform`
   matches the pairing record (mismatch closes with `4003`) and replies `server.welcome`.
3. Client sends heartbeats every `server.welcome.payload.heartbeatIntervalMs`. If no frame is
   received for `missedHeartbeatThreshold` intervals the server closes with `4000`.
4. Client may send workspace registration and session control requests at any time afterwards.

### 1.4 Client → server messages

| `type`                    | Corr. | Payload                                                                | Meaning                                                   |
| ------------------------- | ----- | ---------------------------------------------------------------------- | --------------------------------------------------------- |
| `device.hello`            | no    | `{deviceId, platform: "macos"\|"windows", agentVersion, hostname?}`    | First message; identifies the device.                     |
| `device.heartbeat`        | no    | `{activeOperations?: integer 0..1000}`                                 | Liveness.                                                 |
| `workspace.register`      | no    | `{workspaceId, displayName (1..120), canonicalLocalPath}`              | Create/update workspace for this device.                  |
| `workspace.unregister`    | no    | `{workspaceId}`                                                        | Disable workspace and cancel its pending operations.      |
| `agent.response`          | yes   | `{ok: true, result?} \| {ok: false, error: {code, message, details?}}` | Result of an `agent.request`, matched by `correlationId`. |
| `agent.operationProgress` | yes   | `{requestId, phase, message?}`                                         | Progress notification for a running request.              |
| `agent.error`             | no    | `{code, message, requestId?}`                                          | Asynchronous device error.                                |
| `session.create`          | yes   | `{workspaceId, title?}`                                                | Create a session and start its Claude process.            |
| `session.list`            | yes   | `{}`                                                                   | List this device's sessions.                              |
| `session.resume`          | yes   | `{sessionId}`                                                          | Start a fresh process for a stopped/failed session.       |
| `session.stop`            | yes   | `{sessionId}`                                                          | Stop the process, remove runtime dir, mark stopped.       |
| `session.prompt`          | yes   | `{sessionId, text (1..100000)}`                                        | Send a user prompt to the session's Claude process.       |
| `session.history`         | yes   | `{sessionId, limit? (1..1000)}`                                        | Read persisted history entries.                           |
| `session.logs`            | yes   | `{sessionId, maxBytes? (1..524288)}`                                   | Read the tail of the session transcript file.             |

### 1.5 Server → client messages

| `type`                 | Corr. | Payload                                                                                                 | Meaning                                                                                                                |
| ---------------------- | ----- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `server.welcome`       | no    | `{deviceId, serverTime, heartbeatIntervalMs, missedHeartbeatThreshold, protocolVersion: 1, deviceName}` | Hello accepted; heartbeat parameters are authoritative.                                                                |
| `workspace.registered` | no    | `{workspaceId, enabled}`                                                                                | Registration acknowledged.                                                                                             |
| `agent.request`        | yes   | `{operation: Operation}`                                                                                | Ask the agent to run a workspace operation; `correlationId` = request ID.                                              |
| `agent.cancel`         | yes   | `{requestId, reason?}`                                                                                  | Cancel an in-flight operation (timeout, disconnect, workspace/device removed). `correlationId` = cancelled request ID. |
| `session.status`       | no    | `{session: Session}`                                                                                    | Session state changed.                                                                                                 |
| `session.event`        | no    | `{sessionId, seq, event: {type, …}}`                                                                    | Normalised Claude event for a session.                                                                                 |
| `control.response`     | yes   | `{ok: true, result?} \| {ok: false, error}`                                                             | Reply to any `session.*` request.                                                                                      |
| `device.revoked`       | no    | `{reason}`                                                                                              | Credential revoked; the agent must stop reconnecting and wipe the credential. Socket is closed with `4003`.            |
| `server.error`         | no    | `{code, message, requestId?}`                                                                           | Non-fatal protocol error.                                                                                              |

### 1.6 WebSocket close codes

| Code   | Meaning                                             |
| ------ | --------------------------------------------------- |
| `1009` | Frame exceeds `CCP_MAX_MESSAGE_BYTES`.              |
| `4000` | Heartbeat timeout.                                  |
| `4001` | Replaced by a newer connection for the same device. |
| `4002` | `device.hello` was not the first message.           |
| `4003` | Device revoked or hello identity/platform mismatch. |

Normal closure (`1000`) or other transport errors cause the agent to reconnect with exponential
backoff and jitter (default 500 ms base, 30 s cap, 20% jitter).

### 1.7 Workspace operations (`agent.request.payload.operation`)

Discriminated by `op`; all objects are strict.

| `op`                  | Fields                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `workspace.list`      | —                                                                                          |
| `workspace.info`      | `workspaceId`                                                                              |
| `workspace.listFiles` | `workspaceId`, `path?`, `maxDepth? (1..8)`, `maxResults? (1..2000)`                        |
| `file.read`           | `workspaceId`, `path`                                                                      |
| `file.search`         | `workspaceId`, `query (1..500)`, `regex?`, `include?`, `exclude?`, `maxResults? (1..500)`  |
| `git.status`          | `workspaceId`                                                                              |
| `git.diff`            | `workspaceId`, `path?`, `staged?`                                                          |
| `file.proposePatch`   | `workspaceId`, `path`, `expectedHash` (64 hex), `edits: [{oldText, newText, replaceAll?}]` |
| `file.applyPatch`     | `workspaceId`, `proposalId`                                                                |
| `task.run`            | `workspaceId`, `taskId`, `args?` (up to 32 strings of ≤1000 chars)                         |

`workspaceId` is always chosen by the gateway from the session context; the agent additionally
verifies that the workspace belongs to this device.

Error codes returned inside `agent.response.error.code` include: `WORKSPACE_NOT_FOUND`,
`WORKSPACE_DISABLED`, `INVALID_PATH`, `ABSOLUTE_PATH`, `PATH_TRAVERSAL`, `SYMLINK_ESCAPE`,
`EXCLUDED_PATH`, `SPECIAL_FILE`, `BINARY_FILE`, `FILE_TOO_LARGE`, `NOT_FOUND`, `NOT_A_DIRECTORY`,
`IS_A_DIRECTORY`, `NOT_A_GIT_REPOSITORY`, `GIT_FAILED`, `GIT_TIMEOUT`, `PATCH_CONFLICT`,
`EDIT_NOT_FOUND`, `EDIT_AMBIGUOUS`, `NO_CHANGES`, `PROPOSAL_NOT_FOUND`, `PROPOSAL_EXPIRED`,
`PROPOSAL_ALREADY_USED`, `PROPOSAL_NOT_AVAILABLE`, `APPROVAL_DENIED`, `APPROVAL_TIMEOUT`,
`APPROVAL_CANCELLED`, `APPROVAL_ALREADY_DECIDED`, `TASK_NOT_ALLOWED`, `TASK_ARGS_NOT_ALLOWED`,
`TASK_TIMEOUT`, `CANCELLED`, `LIMIT_EXCEEDED`, `IO_ERROR`.

### 1.8 Correlation, timeouts and no replay

- The gateway keeps a per-device map of pending `agent.request`s. Responses whose `correlationId`
  is unknown (late, duplicate, or for a cancelled request) are dropped silently.
- Each request has a deadline. Filesystem/git requests use `CCP_REQUEST_TIMEOUT_MS` (default 30 s).
  Patch/task requests use `CCP_APPROVAL_TIMEOUT_MS` (default 300 s) and `CCP_TASK_RUN_MAX_MS`
  (default 310 s) added to the deadline because they wait for local user approval and task
  execution. On timeout the gateway sends `agent.cancel`, resolves the caller with
  `504 TIMEOUT`, and drops any late `agent.response`.
- At most `CCP_MAX_PENDING_PER_DEVICE` (default 64) requests may be pending per device; extra
  requests fail with `TOO_MANY_PENDING`.
- Pending requests are rejected (`DEVICE_DISCONNECTED`) on disconnect and (`DEVICE_REVOKED` or
  `WORKSPACE_DISABLED`) when applicable. They are **never** replayed after reconnect.
- The agent does not replay in-flight operations after reconnect either. It caches the last few
  responses keyed by request ID for the lifetime of one connection only, so a duplicate delivery
  of the same request ID on the same connection is not executed twice.
- Session events are streamed live only. After reconnect the gateway does not resend them; clients
  may call `session.history`.

## 2. Gateway HTTP API

Base URL: `http://127.0.0.1:3000` by default (`CCP_HOST`/`CCP_PORT`), HTTPS via Nginx in production.
`CCP_TRUST_PROXY=1` (set in production behind Nginx) makes rate limiting and logs use the first
`X-Forwarded-For` address. JSON request bodies are required for `POST` routes and are limited to
`CCP_MAX_BODY_BYTES` (default 2 MiB; pairing is 4 KiB).

### 2.1 Public endpoints

| Method | Path              | Auth                     | Body                                                                          | Response                                                                                 |
| ------ | ----------------- | ------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET`  | `/health`         | none (restrict at proxy) | —                                                                             | `{ok: true, version, uptimeSeconds, devices:{total,connected}, sessions:{total,active}}` |
| `POST` | `/api/pair`       | pairing code             | `{code, displayName (1..80), platform, agentVersion}` (strict)                | `201 {deviceId, credential, serverTime}`                                                 |
| `POST` | `/api/auth/login` | username + password      | `{username, password, displayName (1..80), platform, agentVersion?}` (strict) | `201 {deviceId, credential, serverTime, account:{id, username, displayName, role}}`      |

`/api/pair` is rate limited per client IP (`CCP_PAIRING_RATE_LIMIT`, default 10 per
`CCP_PAIRING_RATE_WINDOW_MS`, default 300 s). Pairing codes are single-use and expire after the
configured TTL (default 5 min). Unknown, expired, consumed or malformed codes all return
`401 INVALID_PAIRING_CODE` and write a denied audit event.

`/api/auth/login` creates a fresh device row owned by the account (`devices.user_id`) and returns
a device credential exactly like pairing. It shares the login rate limiter with the admin website
(`CCP_LOGIN_RATE_LIMIT`, default 10 per `CCP_LOGIN_RATE_WINDOW_MS`, default 300 s) and returns
`401 INVALID_CREDENTIALS`, `403 ACCOUNT_DISABLED`, `429 RATE_LIMITED`, or `400 INVALID_REQUEST`.
The password is verified against a scrypt hash; unknown usernames still run a dummy hash check.

### 2.2 Owner admin endpoints

All require `Authorization: Bearer <CCP_OWNER_TOKEN>`. If `CCP_OWNER_TOKEN` is unset the admin
API is disabled and returns `503 ADMIN_DISABLED`. Unauthenticated/incorrect requests return
`401 UNAUTHORIZED`. The bundled Nginx configuration denies `/api/admin/` publicly.

| Method | Path                            | Body                      | Response                                                                                                                |
| ------ | ------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/api/admin/pairing-codes`      | `{ttlSeconds? (10..600)}` | `201 {code, expiresAt}` — raw code shown once; only hash stored                                                         |
| `GET`  | `/api/admin/devices`            | —                         | `{devices: [{id, displayName, platform, createdAt, lastSeenAt, revokedAt, connected, agentVersion, userId, username}]}` |
| `POST` | `/api/admin/devices/:id/revoke` | `{}` or empty             | `{revoked: true, alreadyRevoked: boolean}`; closes socket, stops sessions                                               |
| `POST` | `/api/admin/devices/:id/rotate` | `{}` or empty             | `{deviceId, credential}` — new credential shown once; old one invalid                                                   |
| `GET`  | `/api/admin/sessions`           | —                         | `{sessions: [...]}`                                                                                                     |
| `GET`  | `/api/admin/audit?limit=<n>`    | —                         | `{events: [...]}` (most recent first, default 100)                                                                      |
| `POST` | `/api/admin/retention/run`      | `{}` or empty             | `{transcriptsDeleted, auditDeleted, pairingCodesPurged}`                                                                |

### 2.3 Admin website and account API (`/admin`)

The gateway serves a self-contained admin SPA (vanilla HTML/CSS/JS, strict CSP, no inline scripts
or styles) plus JSON endpoints. Pages: `GET /admin`, `/admin/`, `/admin/assets/app.css`,
`/admin/assets/app.js`; `GET /` redirects browsers (`Accept: text/html`) to `/admin`.

Admin website authentication uses a cookie session, separate from the owner bearer token. On
login/setup the gateway generates a random token (`ccp_sess_…`), stores only its SHA-256 hash in
`account_sessions` (12 h TTL), and sets
`ccp_admin_session=<token>; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200` plus `Secure`
when the request is HTTPS (direct TLS socket or `CCP_TRUST_PROXY=1` with
`X-Forwarded-Proto: https`). State-changing requests with an `Origin` header must be same-origin.

| Method | Path                               | Auth          | Body / query                                                | Response / notes                                                                                                                                                                                                                                                |
| ------ | ---------------------------------- | ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/admin/api/status`                | none          | —                                                           | `{ok, setupRequired, setupTokenRequired}`                                                                                                                                                                                                                       |
| `POST` | `/admin/api/setup`                 | setup token\* | `{username, password (10..200), displayName?, setupToken?}` | `201 {ok, account, expiresAt}` + session cookie. Only while zero accounts exist (`409 ALREADY_SET_UP`). \*`setupToken` must equal `CCP_OWNER_TOKEN` when configured; otherwise direct loopback requests without forwarding headers only (`403 SETUP_FORBIDDEN`) |
| `POST` | `/admin/api/login`                 | none          | `{username, password}`                                      | `200 {ok, account, expiresAt}` + session cookie. Admin-role accounts only (`403 ADMIN_REQUIRED`); disabled `403 ACCOUNT_DISABLED`; bad credentials `401 INVALID_CREDENTIALS`                                                                                    |
| `POST` | `/admin/api/logout`                | cookie        | —                                                           | `{ok: true}`, clears cookie and deletes the session                                                                                                                                                                                                             |
| `GET`  | `/admin/api/me`                    | admin cookie  | —                                                           | `{ok, account}`                                                                                                                                                                                                                                                 |
| `POST` | `/admin/api/me/password`           | admin cookie  | `{currentPassword, newPassword}`                            | `{ok: true}`; signs out other admin sessions and re-issues this cookie                                                                                                                                                                                          |
| `GET`  | `/admin/api/overview`              | admin cookie  | —                                                           | `{ok, me, totals:{accounts, activeAccounts, devices, connectedDevices, sessions, usage}, accounts:[summary], recentAudit:[...]}`                                                                                                                                |
| `GET`  | `/admin/api/accounts`              | admin cookie  | —                                                           | `{ok, accounts:[summary]}` (summary = public fields + disabledAt/createdAt/updatedAt/lastLoginAt + deviceCount/activeDeviceCount/sessionCount/usage totals)                                                                                                     |
| `POST` | `/admin/api/accounts`              | admin cookie  | `{username, password, displayName?, role?}`                 | `201 {ok, account}`; username is lower-cased (3–32 chars `[a-z0-9._-]`, starts alphanumeric); `409 USERNAME_TAKEN`                                                                                                                                              |
| `GET`  | `/admin/api/accounts/:id?days=30`  | admin cookie  | `days` 1..365                                               | `{ok, account, usage:{allTime, range:{days, since, totals, byModel, daily}, recent}, devices, sessions}`                                                                                                                                                        |
| `POST` | `/admin/api/accounts/:id/disable`  | admin cookie  | —                                                           | Disables account, deletes its web sessions, revokes all its devices (stops sessions/closes WS). `409 CANNOT_DISABLE_SELF` / `LAST_ADMIN`                                                                                                                        |
| `POST` | `/admin/api/accounts/:id/enable`   | admin cookie  | —                                                           | Re-enables account; revoked devices stay revoked (sign in again to get a new device)                                                                                                                                                                            |
| `POST` | `/admin/api/accounts/:id/password` | admin cookie  | `{password}`                                                | Resets password and signs out all web sessions for the account                                                                                                                                                                                                  |
| `POST` | `/admin/api/devices/:id/revoke`    | admin cookie  | —                                                           | Revokes a device (same effect as owner API); `{ok, revoked, alreadyRevoked, deviceId}`                                                                                                                                                                          |

Usage totals include `{turns, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens,
totalTokens, costUsd, estimatedTurns}`. Each recorded turn has a `source`: `claude-result`
(`usage` on the stream-json `result` event), `claude-assistant` (sum of `usage` on `assistant`
events in the turn), or `estimated` (`estimated: true`; ~4 characters per token from prompt and
assistant text, cost omitted). Usage is attributed to the account that owns the session's device
at completion time (`null` for legacy pairing-code devices).

## 3. Gateway IPC socket (MCP bridge)

- Unix domain socket at `CCP_IPC_SOCKET` or `<CCP_DATA_DIR>/gateway-ipc.sock`, mode `0600` inside
  a `0700` directory; Windows development uses `\\.\pipe\central-claude-ipc`.
- Single route: `POST /ipc/tool`.
- Required headers: `x-session-id: <sessionId>`, `x-bridge-token: <192-bit hex token>`,
  `content-type: application/json`.
- Request body (strict): `{tool: <one of the nine tool names>, arguments: object}`.
- Success response: `200 {ok: true, result: <tool result>}`.
- Errors use a uniform JSON body and HTTP status:
  `{ok: false, error: {code, message, details?}}`.

The token is compared in constant time against the live runtime for that session ID. Unknown
sessions, stopped sessions, old tokens after resume, and tokens presented for another session all
return `401 BRIDGE_UNAUTHORIZED` and write a denied `mcp.bridge_auth` audit event. Valid tokens
for a session whose device is currently offline return `503 DEVICE_DISCONNECTED`.

`executeTool` argument validation rejects unknown keys (including `workspaceId`, `deviceId`,
`sessionId`), returning `INVALID_ARGUMENTS` (400). Calling a tool not in the session's allowlist
returns `403 TOOL_NOT_ALLOWED`.

## 4. Local agent loopback API

- Binds `127.0.0.1:<CCP_AGENT_IPC_PORT>` (default 43110; `0` picks an ephemeral port). Never binds
  a non-loopback address.
- Every request must send `x-agent-token: <per-installation token>` (stored in
  `<agentHome>/ipc-token`, mode `0600`). A missing/wrong token returns `401 UNAUTHORIZED`.
- The `Host` header must be a loopback host with the listening port (`127.0.0.1:<port>`,
  `localhost:<port>`, `[::1]:<port>`), otherwise `403 FORBIDDEN_HOST`.
- Requests carrying any `Origin` header are rejected with `403 FORBIDDEN_ORIGIN` (browser defence).
- Error body: `{ok: false, error: {code, message}}`; success body: `{ok: true, ...}` or
  `{ok: true, result}` for `/api/request`. Status mapping: `UNAUTHORIZED`/`INVALID_PAIRING_CODE`/
  `INVALID_CREDENTIALS` 401, `FORBIDDEN_*`/`ACCOUNT_DISABLED` 403, `*_NOT_FOUND` 404,
  `APPROVAL_ALREADY_DECIDED`/`WORKSPACE_REGISTRATION_TIMEOUT`/
  `SESSION_NOT_RUNNING`/`SESSION_STOPPING`/`INVALID_SESSION_STATE`/`WORKSPACE_DISABLED`/`PATCH_CONFLICT`
  409, `PAYLOAD_TOO_LARGE` 413, `RATE_LIMITED` 429, `NOT_PAIRED`/`NOT_CONNECTED` 503,
  `CONTROL_TIMEOUT`/`LOGIN_UNREACHABLE`/`PAIRING_UNREACHABLE` 504, other 400.

| Method   | Path                        | Body                                          | Response                                                                                                                         |
| -------- | --------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/status`               | —                                             | `{pairing, connection, workspaces, pendingApprovals, …}` status view                                                             |
| `GET`    | `/api/snapshot`             | —                                             | Full UI snapshot: pairing/connection state, `account` (or null), workspaces, approvals, proposals (never secrets)                |
| `POST`   | `/api/pair`                 | `{vpsUrl, code, displayName?}`                | Pairs with the gateway and connects; `{ok, deviceId, deviceName, serverUrl, account: null}`                                      |
| `POST`   | `/api/login`                | `{vpsUrl, username, password, displayName?}`  | Signs in via gateway `/api/auth/login`, stores the device credential, connects; `{ok, deviceId, deviceName, serverUrl, account}` |
| `POST`   | `/api/logout`               | `{}`                                          | Disconnects, deletes the stored device credential, clears identity; `{ok, wasPaired}`                                            |
| `POST`   | `/api/connect`              | `{}`                                          | Reconnect now                                                                                                                    |
| `POST`   | `/api/disconnect`           | `{}`                                          | Disconnect and suppress auto-reconnect until connected again/restart                                                             |
| `GET`    | `/api/workspaces`           | —                                             | `{workspaces: [...]}` public workspace metadata                                                                                  |
| `POST`   | `/api/workspaces`           | `{path, displayName?}`                        | Registers a local folder; `201 {workspace, workspaceId}`                                                                         |
| `DELETE` | `/api/workspaces/:id`       | —                                             | Unregisters a workspace                                                                                                          |
| `GET`    | `/api/proposals`            | —                                             | `{proposals: [...]}` patch proposal summaries                                                                                    |
| `DELETE` | `/api/proposals/:id`        | —                                             | Dismisses a proposal                                                                                                             |
| `GET`    | `/api/approvals`            | —                                             | `{approvals: [...], pending: number}`                                                                                            |
| `POST`   | `/api/approvals/:id/decide` | `{decision: "approve"\|"deny", reason?}`      | `200 {ok, approval}`; 404 `APPROVAL_NOT_FOUND`; 409 `APPROVAL_ALREADY_DECIDED`                                                   |
| `POST`   | `/api/request`              | `{type: SessionControlType, payload: object}` | Proxies one correlated control request over WSS; `{ok: true, result}` or error                                                   |
| `GET`    | `/api/events`               | —                                             | Server-Sent Events stream (see below)                                                                                            |

Allowed `/api/request` types: `session.create`, `session.list`, `session.resume`, `session.stop`,
`session.prompt`, `session.history`, `session.logs`. The payload is validated by the gateway's
strict schemas. Anything else returns 400 `INVALID_REQUEST`. If the device is not paired or not
connected, the proxy fails with 503 `NOT_PAIRED` / `NOT_CONNECTED`. If the gateway does not answer
within the control timeout (50 s for normal requests, 5 min for `session.prompt`) the proxy fails
with 504 `CONTROL_TIMEOUT`.

### 4.1 SSE event stream (`GET /api/events`)

`text/event-stream`. Immediately after subscribing the agent writes a `snapshot` event, then
streams changes:

| `event:`     | `data:` JSON                                                                       |
| ------------ | ---------------------------------------------------------------------------------- |
| `snapshot`   | `AgentSnapshot` (see `/api/snapshot`)                                              |
| `connection` | `ConnectionStatus` (`{state, attempt, retryInMs?, …}`)                             |
| `session`    | a raw `session.event` or `session.status` server message (including its `payload`) |
| `approval`   | the full current approvals list                                                    |
| `revoked`    | `{reason}` after the device credential was revoked and wiped                       |
| `login`      | `{deviceId, deviceName, serverUrl, account}` after account sign-in                 |
| `logout`     | `{deviceId}` after local sign-out                                                  |

`AgentSnapshot.account` is `{id, username, displayName, role}` for account-signed-in devices and
`null` for legacy pairing-code devices. `snapshot` events are also emitted when workspaces change.
There is no replay of missed events; reconnect and re-read `/api/snapshot`.

## 5. MCP tools

Exposed by the stdio MCP bridge, server name `local-workspace`, version `0.1.0`. Tool names are
prefixed by Claude as `mcp__local-workspace__<tool>`.

| Tool                   | Arguments                                                        | Annotations                | Behaviour                                                                                     |
| ---------------------- | ---------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| `workspace_info`       | `{}`                                                             | readOnly                   | Metadata, limits, task allowlist for the bound workspace                                      |
| `workspace_list_files` | `{path?, maxDepth? (1..8), maxResults? (1..2000)}`               | readOnly                   | Bounded relative paths; exclusions omitted; symlinks skipped                                  |
| `file_read`            | `{path}`                                                         | readOnly                   | UTF-8 text ≤ `maxReadBytes`; returns `{content, sha256, size, path, modifiedAt, workspaceId}` |
| `file_search`          | `{query, regex?, include?, exclude?, maxResults? (1..500)}`      | readOnly                   | Literal or regex search with bounded files/results/time                                       |
| `git_status`           | `{}`                                                             | readOnly                   | Porcelain status; fails with `NOT_A_GIT_REPOSITORY`                                           |
| `git_diff`             | `{path?, staged?}`                                               | readOnly                   | Bounded unified diff                                                                          |
| `file_propose_patch`   | `{path, expectedHash, edits: [{oldText, newText, replaceAll?}]}` | readOnly (non-destructive) | Returns `{proposalId, diff, …}`; never writes                                                 |
| `file_apply_patch`     | `{proposalId}`                                                   | destructive                | Requires local approval; re-checks hash; atomic write; single-use proposal                    |
| `task_run_approved`    | `{taskId, args?}`                                                | destructive                | Requires local approval; allowlisted command only; bounded output                             |

All tool results are returned as MCP text content containing JSON. Errors are returned as tool
errors (`isError: true`) with `{error: {code, message, details?}}` so the model can react.

Arguments are strict: `sessionId`, `deviceId`, `workspaceId` and any other unexpected key are
rejected (`INVALID_ARGUMENTS`), first by the bridge's own Zod schemas and again by the gateway.

### 5.1 Patch and task flow over MCP

- `file_propose_patch` → `file.proposePatch` operation → proposal stored on the local agent.
- `file_apply_patch` → `file.applyPatch` operation → local agent creates a pending approval and
  holds the request open. The extension sees the approval via SSE, the user clicks Approve/Deny,
  then the agent verifies and writes (or returns `APPROVAL_DENIED`). If the approval times out the
  tool returns `APPROVAL_TIMEOUT`.
- `task_run_approved` → `task.run` operation → approval → spawn allowlisted command → returns
  `{taskId, exitCode, signal, timedOut, cancelled, stdout, stderr, stdoutTruncated, stderrTruncated, durationMs}`.

## 6. Claude CLI integration

`ClaudeCliRunner` (used unless `CCP_CLAUDE_MOCK=1`) spawns `CCP_CLAUDE_BIN` (default `claude`)
once per session with the session runtime directory as `cwd` and a scrubbed environment
(allowlisted base variables plus `CLAUDE_*` and `ANTHROPIC_*`).

Arguments built by `buildClaudeCliArgs`:

```text
--print --verbose --input-format stream-json --output-format stream-json
--strict-mcp-config --mcp-config <runtimeDir>/session-mcp.json
--allowedTools mcp__local-workspace__<tool1>,mcp__local-workspace__<tool2>,…
[--tools ""]                 # when CCP_CLAUDE_DISABLE_BUILTIN_TOOLS is not false (default)
[additional args from CCP_CLAUDE_EXTRA_ARGS]
```

- `session-mcp.json` (mode `0600`) declares the stdio MCP server:
  `node <apps/mcp-bridge/dist/main.js>` with `CCP_SESSION_ID`, `CCP_BRIDGE_TOKEN` and
  `CCP_IPC_SOCKET` in its environment.
- Prompts are written to stdin as one JSON line per turn:
  `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"<prompt>"}]}}`.
- Stdout is read line by line; each JSON object is normalised to a session event:
  - `system` (subtype `init`) → `{type: "system", subtype, sessionId?, model?}`
  - `assistant` → `{type: "assistant", text, toolCalls: [{id?, name, input?}], model?, usage?}`
  - `user` tool results → `{type: "tool_result", toolResults: [{toolUseId?, content?, isError?}]}`
  - `result` → `{type: "result", subtype, isError, result?, durationMs?, numTurns?, totalCostUsd?, usage?, model?}`
  - `usage` (when present) is normalised to `{inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens}`
    from `input_tokens`/`output_tokens`/`cache_creation_input_tokens`/`cache_read_input_tokens`
    (camelCase accepted too); objects without recognised counters are omitted entirely.
  - unknown shapes → `{type: "raw", …}` (truncated) so nothing crashes; non-JSON stdout lines are
    logged and skipped.
- On each `result` event the gateway records one `usage_events` row attributed to the device's
  account: `claude-result` usage if present, otherwise the sum of assistant-message usage for the
  turn (`claude-assistant`), otherwise a flagged estimate (`estimated`) from prompt + assistant
  text length (~4 chars/token, no cost). `total_cost_usd` is stored as `costUsd` when reported.
- stderr lines are logged (truncated) and never forwarded as events.
- Stop = `SIGTERM` to the process group, then `SIGKILL` after 5 s.

**Verification status:** the exact flag names, `--tools ""` availability and stream-json event
shapes above were written against Claude Code CLI documentation available at development time and
have **not** been executed against a real `claude` binary in this repository's build environment.
Run `deployment/scripts/verify-claude-cli.sh` on the VPS and compare with `claude --help` before
production use. `CCP_CLAUDE_EXTRA_ARGS` and `CCP_CLAUDE_DISABLE_BUILTIN_TOOLS` exist for adjusting
the invocation without code changes.

## 7. Error codes (gateway, HTTP and control responses)

| Code                              | HTTP | Meaning                                                             |
| --------------------------------- | ---- | ------------------------------------------------------------------- |
| `INVALID_JSON`                    | 400  | Body is not valid JSON                                              |
| `INVALID_REQUEST`                 | 400  | Schema validation failed                                            |
| `INVALID_ARGUMENTS`               | 400  | MCP tool arguments invalid or contain forbidden keys                |
| `TOO_LARGE` / `PAYLOAD_TOO_LARGE` | 413  | Request body over limit                                             |
| `UNAUTHORIZED`                    | 401  | Missing/invalid credentials (owner bearer, admin cookie, or device) |
| `INVALID_CREDENTIALS`             | 401  | Wrong username or password (device or admin login)                  |
| `ACCOUNT_DISABLED`                | 403  | Account or its device has been disabled                             |
| `ADMIN_REQUIRED`                  | 403  | Admin website login by a non-admin account                          |
| `ADMIN_DISABLED`                  | 503  | `CCP_OWNER_TOKEN` not configured                                    |
| `INVALID_PAIRING_CODE`            | 401  | Unknown/expired/consumed pairing code                               |
| `RATE_LIMITED`                    | 429  | Too many pairing or login attempts from this IP                     |
| `ALREADY_SET_UP`                  | 409  | First-admin setup attempted after an account exists                 |
| `INVALID_SETUP_TOKEN`             | 403  | Setup token does not match `CCP_OWNER_TOKEN`                        |
| `SETUP_FORBIDDEN`                 | 403  | Tokenless setup from a non-direct/loopback request                  |
| `SETUP_REQUIRED`                  | 409  | Admin login before the first admin account exists                   |
| `USERNAME_TAKEN`                  | 409  | Account username already exists                                     |
| `ACCOUNT_NOT_FOUND`               | 404  | Unknown account id                                                  |
| `CANNOT_DISABLE_SELF`             | 409  | Admin attempted to disable their own account                        |
| `LAST_ADMIN`                      | 409  | Attempt to disable the last active admin                            |
| `FORBIDDEN_ORIGIN`                | 403  | Browser request with a mismatched Origin                            |
| `NOT_FOUND`                       | 404  | Unknown route/device/session                                        |
| `SESSION_NOT_FOUND`               | 404  | Session does not exist or belongs to another device                 |
| `WORKSPACE_NOT_FOUND`             | 404  | Workspace does not exist or belongs to another device               |
| `WORKSPACE_DISABLED`              | 409  | Workspace was unregistered                                          |
| `SESSION_NOT_RUNNING`             | 409  | Prompt sent to a session that is not idle/running                   |
| `AGENT_NOT_CONNECTED`             | 503  | Owning device is offline for this request                           |
| `DEVICE_DISCONNECTED`             | 503  | Device went offline while the request was in flight                 |
| `DEVICE_REVOKED`                  | 403  | Device was revoked                                                  |
| `TIMEOUT`                         | 504  | Device did not answer before the request deadline                   |
| `TOO_MANY_PENDING`                | 429  | Pending request limit reached                                       |
| `BRIDGE_UNAUTHORIZED`             | 401  | Unknown session/token on the IPC socket                             |
| `TOOL_NOT_ALLOWED`                | 403  | Tool not in this session's allowed tools                            |
| `SESSION_CONTEXT_MISMATCH`        | 403  | Session/device/workspace context no longer matches                  |
| `INTERNAL_ERROR`                  | 500  | Unexpected server failure                                           |
