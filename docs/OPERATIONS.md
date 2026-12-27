# Operations Runbook

Day-to-day operation of a centrally administered deployment (one server owner, multiple server
accounts). Commands assume the gateway env file is loaded
(`set -a; . /etc/central-claude/central-claude.env; set +a`) or run as `claudehost` with
`CCP_DATA_DIR` set.

## 1. Health and status

```bash
# On the VPS (loopback only)
curl -s http://127.0.0.1:3000/health | jq
# From the service manager
systemctl status central-claude-gateway
journalctl -u central-claude-gateway -n 100 --no-pager
# Accounts and devices
node apps/server/dist/cli.js account list
node apps/server/dist/cli.js devices list
```

Admin website: `https://your.domain.example/admin` (through Nginx) or
`http://127.0.0.1:3000/admin` on the VPS / via SSH tunnel. It shows account counts, devices,
sessions, token usage and recent audit events, and lets admins create/disable accounts, reset
passwords and revoke devices. See `docs/DEPLOYMENT.md` section 8.1 for the direct-IP (plain HTTP)
option and its warnings.

`/health` returns `{ok, version, uptimeSeconds, devices:{total, connected}, sessions:{total, active}}`.
The bundled Nginx config only allows `/health` from loopback/local addresses. Do not expose it
publicly if you consider device counts sensitive.

Monitor: disk space on `/var/lib/central-claude` (SQLite + transcripts + runtime dirs), memory,
CPU and process count of `claude` processes, journald growth, failed systemd restarts. A reasonable
starting point is an alert when disk usage exceeds 80%, when `claude` process count approaches your
sized session budget, or when the service restarts repeatedly.

Listing state from SQLite:

```bash
central-server devices list
central-server sessions list
central-server audit list --limit 50
```

## 2. Accounts, users, pairing and device revocation

### Accounts and first admin

- **First admin:** open `/admin`. While no accounts exist the page shows a setup form; enter
  `CCP_OWNER_TOKEN` when prompted (always required when the gateway has an owner token, which is
  the recommended production setting). On a VPS without a reachable admin site use
  `central-server account create <username> --role admin --display-name "<name>" --password '<pw>'`
  (or set `CCP_ACCOUNT_PASSWORD` instead of putting the password in shell history).
- **Create a user:** Admin website → Create account (role `user` in normal cases). Users sign in
  from VS Code (or `central-agent login`) with that username and password.
- **Disable an account:** Admin website → account → Disable account. This signs out its admin web
  sessions, revokes all of its devices (stopping their sessions and closing their WebSockets), and
  blocks future logins. You cannot disable yourself or the last active admin.
- **Enable an account:** re-enables login; revoked devices stay revoked, so the person signs in
  again on a new device identity (workspace registrations owned by the same account are
  transferred automatically on `workspace.register`).
- **Reset password:** Admin website → account → Set password, or
  `central-server account password <username> --password '<new>'`. All admin web sessions for the
  account are signed out.
- **Self-service password:** signed-in admins can change their own password via
  `POST /admin/api/me/password` (`{currentPassword, newPassword}`).

### Sign a new computer in (preferred)

1. On the client: open the VS Code Central Claude view and fill the **Sign in** card (server URL,
   username, password, optional device name). Or run
   `central-agent login --vps https://your.host --username <user> --password '<pw>' --name "Name"`.
2. Verify: `central-agent status` shows connected and the account; the admin website lists the new
   device under the account.
3. Signing out (`central-agent logout` or VS Code "Sign out") deletes the device credential from
   the client. Revoke the device in the admin site to also remove its server-side access.

### Pair a new computer (fallback)

1. On the VPS: `central-server pairing-code --ttl 300` (or `POST /api/admin/pairing-codes`).
   The code prints once; only its SHA-256 hash is stored.
2. On the client: `central-agent pair --vps https://your.host --code <CODE> --name "Name"` or use
   the VS Code "Pair with a one-time code" fallback / "Pair Device" command.
3. Verify: `central-agent status` shows connected; `central-server devices list` shows the device.
   Pairing-code devices are not linked to an account (`userId: null`) and have no account usage.

Revoking a device:

```bash
central-server devices revoke <deviceId>
# or, for immediate socket closure while the gateway is running:
curl -s -X POST http://127.0.0.1:3000/api/admin/devices/<deviceId>/revoke \
  -H "Authorization: Bearer $CCP_OWNER_TOKEN" -H 'content-type: application/json' -d '{}'
```

Effects: device marked revoked, audit event written (never credentials), pending requests rejected
(`DEVICE_REVOKED`), `device.revoked` sent, socket closed with 4003, all device sessions stopped and
runtime directories removed, future upgrades with the old credential rejected with 401. The agent
stops reconnecting and wipes its stored credential. The CLI variant writes SQLite from a separate
process: a running gateway rejects the device on its next message / new upgrade, but does not push
`device.revoked` and close the socket at the instant of the CLI call. Use the admin API when
immediate teardown is required. Revoking twice is idempotent (`alreadyRevoked: true`).

Rotating a credential (`central-server devices rotate <deviceId>`): invalidates the old credential
hash immediately and prints a new credential once. Re-provision the client (the normal path is to
revoke the device and sign in again).

## 2a. Usage reporting

The admin website shows per-account Claude token usage and cost:

- One row is recorded each time a session turn finishes (a `result` event from Claude CLI), using
  `usage` from the result (`source: claude-result`), otherwise the sum of `usage` from assistant
  messages in that turn (`claude-assistant`), otherwise a rough estimate (~4 chars/token) flagged
  `estimated: true` with cost left empty.
- Attribution uses the account that owns the session's device (`devices.user_id`). Usage from
  legacy pairing-code devices is stored with no account and is not shown under any account.
- `costUsd` is whatever `total_cost_usd` the CLI reports for that turn; it is not a bill.
- **Verify once on your CLI version:** run a prompt, open the account's page in `/admin`, and look
  at the source column of "Recent turns". If every turn says `estimated`, the CLI output shape in
  your version lacks `usage` fields; token counts are approximations. Inspect a raw result event
  (`central-server sessions list` → VS Code Session Logs) before relying on numbers.
- Per-turn usage is trimmed with the audit retention window (`CCP_AUDIT_RETENTION_DAYS`, default
  90 days). Lifetime totals only cover retained rows.

## 3. Sessions

- **Create:** in VS Code (or `POST /api/request` `{type:"session.create", payload:{workspaceId, title?}}`
  on the agent loopback API).
- **Prompt:** `{type:"session.prompt", payload:{sessionId, text}}`. If the agent is offline the
  call fails with 503/`NOT_CONNECTED`; if the session is stopped it fails with 409
  `SESSION_NOT_RUNNING`.
- **Stop:** `{type:"session.stop", payload:{sessionId}}` — kills the process group (SIGTERM then
  SIGKILL after 5 s), removes `<dataDir>/sessions/<id>` (bridge token/MCP config) and marks the
  session `stopped`. History and log file survive.
- **Resume:** `{type:"session.resume", payload:{sessionId}}` — starts a fresh process with a new
  bridge token; old tokens are dead. History continues with increasing sequence numbers.
- **History/logs:** `session.history` returns `{events}` (`user_prompt`, `event`, `lifecycle`);
  `session.logs` returns the tail of the JSONL transcript with truncation info. Never contains
  bridge tokens or credentials by construction; still treat as sensitive (prompts + tool output).

Sessions left in `waiting_for_agent` (device was offline at creation) start automatically when the
agent reconnects. After a gateway restart or crash, sessions that were `running`/`idle` may be
`failed`/stale; resume them. Runtime directories left by a crash are inert (their bridge tokens are
not registered) and are overwritten on resume.

## 4. Retention

Defaults: transcripts/logs 30 days (`CCP_TRANSCRIPT_RETENTION_DAYS`), audit rows 90 days
(`CCP_AUDIT_RETENTION_DAYS`), sweep hourly (`CCP_RETENTION_SWEEP_MS`) plus at startup.

- Sweep deletes transcript files of non-active sessions whose `updatedAt` is older than the
  transcript window; the session metadata row remains. Logs belonging to sessions with a live
  runtime are skipped.
- Audit rows older than the audit window are deleted.
- Usage events older than the audit window and expired admin website sessions are purged.
- Pairing codes that are expired and consumed/expired are purged.

Manual run:

```bash
central-server retention run
# or
curl -s -X POST http://127.0.0.1:3000/api/admin/retention/run \
  -H "Authorization: Bearer $CCP_OWNER_TOKEN" -H 'content-type: application/json' -d '{}'
```

The response reports `{transcriptsDeleted, auditDeleted, pairingCodesPurged}`. Changing the
windows only affects future sweeps. To honour a shorter retention, lower the env values and run a
sweep. To retain longer, raise them before data would be purged (expired data cannot be recovered).

## 5. Audit and logs

- Audit events live in SQLite (`audit_events`): pairing code creation/consumption and denied
  attempts, account setup/login/create/disable/enable/password reset/logout, admin website
  login/logout/device revoke, device hello/connect/disconnect errors, revocations/rotations,
  workspace registration, session lifecycle and prompts, MCP tool outcomes, bridge auth failures,
  retention purges. View with `central-server audit list --limit N`,
  `GET /api/admin/audit?limit=N`, or the admin website's Recent activity table.
- Application logs are structured JSON on stdout (journald for the service) and on the agent at
  stdout plus `<agentHome>/agent.log` (rotated at 5 MiB to `agent.log.1`). Secret-looking keys and
  patterns are redacted; raw credentials, pairing codes, bridge tokens and owner tokens are never
  logged by design. See `packages/logging`.
- Useful grep targets in journald: `"level":"error"`, `device.revoke`, `mcp.bridge_auth`,
  `claude.stderr`, `Heartbeat timeout`, `retention`.

## 6. Incident response

### Suspected device compromise

1. Revoke immediately in the admin website (account → device → Revoke) or admin API / CLI:
   `central-server devices revoke <deviceId>`. If the account itself is compromised, disable the
   account instead — that signs out its web sessions and revokes all its devices at once.
2. Confirm audit has `device.revoke` (or `account.disable`) allowed; confirm socket closed and
   sessions stopped (`central-server sessions list`, `systemctl` logs).
3. On the compromised client, delete `~/.central-claude-agent` and Keychain/DPAPI entries, or
   sign out in VS Code.
4. Review `audit_events` and transcripts from that device for unexpected tool calls (`mcp.tool.*`)
   and prompts. Rotate the account password and `CCP_OWNER_TOKEN` if either was exposed.
5. Sign in / pair anew only after cleaning the client.

### Compromised admin account or website session

1. In `/admin` (from another admin) or with
   `central-server account password <username> --password '<new>'`, reset the password. This
   signs out all admin website sessions for that account.
2. If the account is suspect, disable it; create a new admin account if needed (the CLI
   `account create ... --role admin` is always available on the VPS).
3. Review `account.login`, `admin.login`, `account.create`, `account.disable` and `device.revoke`
   audit events for unauthorized changes.
4. Rotate the Claude CLI login if it may have been used for first-admin setup; rotate the Claude
   CLI login only if the VPS itself was compromised.

### Gateway or owner-token compromise

1. Stop the service (`systemctl stop central-claude-gateway`).
2. Rotate `CCP_OWNER_TOKEN` in the env file.
3. Rotate all device credentials (`devices rotate` or revoke + re-sign-in/re-pair) and reset admin
   account passwords, since credentials, account hashes and transcripts were reachable to
   root/claudehost.
4. Rotate the Claude CLI login for `claudehost` if the VPS was fully compromised.
5. Restore the gateway from a known-good backup or rebuild, then investigate logs.

### VPS disk full / stuck sessions

1. Check `du -sh /var/lib/central-claude/*` — runtime dirs under `sessions/` are transient.
2. Stop orphaned sessions or restart the gateway (cleans runtime dirs; running sessions stop).
3. Run retention manually; consider lowering transcript retention.
4. Check for leftover `claude` processes (`ps -u claudehost`) and kill only after understanding why
   the runtime map missed them.

### Claude CLI failures

- `journalctl -u central-claude-gateway | grep claude.stderr` shows truncated stderr lines.
- Session `failed` with `lastError` in `central-server sessions list`; inspect the JSONL transcript
  under `<dataDir>/logs/sessions/`.
- Verify `claude --version`, `claude --help`, and re-run `deployment/scripts/verify-claude-cli.sh`.
- Authentication failures with the Claude account are outside the platform: re-authenticate as
  `claudehost` using the official CLI flow.

### Agent cannot connect

1. Client: `central-agent status --json`; check `~/.central-claude-agent/agent.log`.
2. Verify TLS/DNS/reverse proxy from the client: `curl -I https://your.host/health`.
3. Check `central-server devices list` (revoked? last seen?) and journald for
   `401` upgrades, `4003` platform mismatch, or rate limiting.
4. HTTP 401 on pairing/sign-in: code expired/used or wrong VPS URL; wrong username/password;
   account disabled (403 `ACCOUNT_DISABLED`).
5. HTTP 429 on pairing/sign-in: per-IP rate limit (pairing default 10/5 min, login default
   10/5 min); wait or retry from a different path. Behind Nginx, `CCP_TRUST_PROXY=1` must be set
   so real client IPs are used.
6. Ensure the client did not fall into `revoked` state; if so, sign in again (or re-pair after
   issuing a new code).
7. If using `http://<server-ip>:3000`, the local agent needs `CCP_ALLOW_INSECURE_HTTP=true`;
   otherwise it rejects the non-loopback URL.

## 7. Routine maintenance checklist

- [ ] OS security updates at least weekly; reboot when the kernel updates.
- [ ] Keep Node, pnpm, Claude CLI and dependencies patched; rebuild after upgrades.
- [ ] Verify backups exist, are encrypted, and restore was tested at least once.
- [ ] Run `verify-claude-cli.sh` after every Claude CLI upgrade.
- [ ] Review `central-server devices list` and the admin website — revoke devices/disable accounts
      you no longer use.
- [ ] Review tokens/cost per account in `/admin` for anomalies; verify usage sources are not all
      `estimated` after Claude CLI upgrades.
- [ ] Review audit for unexpected `mcp.bridge_auth` denials, `account.login` failures or pairing
      failures.
- [ ] Confirm disk usage and session/process counts are within the VPS size.
- [ ] Rotate `CCP_OWNER_TOKEN` if it was ever stored in shell history, chat, or logs.
- [ ] Periodically review `DEFAULT_EXCLUSIONS` / `CCP_AGENT_EXCLUSIONS` for your repositories
      (for example `**/token*` may hide innocent files; widen deliberately, never remove all
      exclusions for sensitive repos).
