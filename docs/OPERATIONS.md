# Operations Runbook

Day-to-day operation of a single-owner deployment. Commands assume the gateway env file is loaded
(`set -a; . /etc/central-claude/central-claude.env; set +a`) or run as `claudehost` with
`CCP_DATA_DIR` set.

## 1. Health and status

```bash
# On the VPS (loopback only)
curl -s http://127.0.0.1:3000/health | jq
# From the service manager
systemctl status central-claude-gateway
journalctl -u central-claude-gateway -n 100 --no-pager
```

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

## 2. Pairing, revoking and rotating devices

### Pair a new computer

1. On the VPS: `central-server pairing-code --ttl 300` (or `POST /api/admin/pairing-codes`).
   The code prints once; only its SHA-256 hash is stored.
2. On the client: `central-agent pair --vps https://your.host --code <CODE> --name "Name"` or use
   the VS Code "Pair Device" command.
3. Verify: `central-agent status` shows connected; `central-server devices list` shows the device.

Revoking:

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
revoke and pair again).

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
  attempts, device hello/connect/disconnect errors, revocations/rotations, workspace registration,
  session lifecycle and prompts, MCP tool outcomes, bridge auth failures, retention purges.
  View with `central-server audit list --limit N` or `GET /api/admin/audit?limit=N`.
- Application logs are structured JSON on stdout (journald for the service) and on the agent at
  stdout plus `<agentHome>/agent.log` (rotated at 5 MiB to `agent.log.1`). Secret-looking keys and
  patterns are redacted; raw credentials, pairing codes, bridge tokens and owner tokens are never
  logged by design. See `packages/logging`.
- Useful grep targets in journald: `"level":"error"`, `device.revoke`, `mcp.bridge_auth`,
  `claude.stderr`, `Heartbeat timeout`, `retention`.

## 6. Incident response

### Suspected device compromise

1. Revoke immediately via admin API (or extension admin command) / CLI:
   `central-server devices revoke <deviceId>`.
2. Confirm audit has `device.revoke` allowed; confirm socket closed and sessions stopped
   (`central-server sessions list`, `systemctl` logs).
3. On the compromised client, delete `~/.central-claude-agent` and Keychain/DPAPI entries.
4. Review `audit_events` and transcripts from that device for unexpected tool calls (`mcp.tool.*`)
   and prompts. Rotate `CCP_OWNER_TOKEN` if it was exposed.
5. Pair anew only after cleaning the client.

### Gateway or owner-token compromise

1. Stop the service (`systemctl stop central-claude-gateway`).
2. Rotate `CCP_OWNER_TOKEN` in the env file.
3. Rotate all device credentials (`devices rotate` or revoke + re-pair) since credentials and
   transcripts were reachable to root/claudehost.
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
4. HTTP 401 on pairing: code expired/used or wrong VPS URL; issue a new code.
5. HTTP 429 on pairing: per-IP rate limit (default 10/5 min); wait or issue the code and pair from
   a different path. Behind Nginx, `CCP_TRUST_PROXY=1` must be set so real client IPs are used.
6. Ensure the client did not fall into `revoked` state; if so, re-pair after issuing a new code.

## 7. Routine maintenance checklist

- [ ] OS security updates at least weekly; reboot when the kernel updates.
- [ ] Keep Node, pnpm, Claude CLI and dependencies patched; rebuild after upgrades.
- [ ] Verify backups exist, are encrypted, and restore was tested at least once.
- [ ] Run `verify-claude-cli.sh` after every Claude CLI upgrade.
- [ ] Review `central-server devices list` — revoke computers you no longer use.
- [ ] Review audit for unexpected `mcp.bridge_auth` denials or pairing failures.
- [ ] Confirm disk usage and session/process counts are within the VPS size.
- [ ] Rotate `CCP_OWNER_TOKEN` if it was ever stored in shell history, chat, or logs.
- [ ] Periodically review `DEFAULT_EXCLUSIONS` / `CCP_AGENT_EXCLUSIONS` for your repositories
      (for example `**/token*` may hide innocent files; widen deliberately, never remove all
      exclusions for sensitive repos).
