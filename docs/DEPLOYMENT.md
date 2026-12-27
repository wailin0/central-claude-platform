# Deployment Guide (VPS + clients)

This guide deploys the gateway on a single-owner Linux VPS and the local agent + VS Code extension
on your macOS/Windows computers. Bundled assets under `deployment/` are starting points — review
them against your distro and security requirements before exposing anything to the internet.

## 1. Architecture recap

- The VPS runs `central-server` behind Nginx (TLS) plus the Claude Code CLI. It stores only
  metadata, transcripts/logs (plaintext, 0600), runtime dirs, and **no repository clone**.
- Client machines run `central-agent` (outbound WSS only) and the VS Code extension.
- File contents requested by Claude travel agent → VPS (in memory) → Claude CLI → Anthropic API.
  Prompts and transcripts are stored on the VPS for 30 days by default; audit events for 90.
- **Sizing:** budget memory per concurrent Claude CLI process; start with 2 vCPU / 4 GB and
  measure. Do not assume one small VPS can run unlimited sessions. Keep OS and Node patched.

## 2. VPS provision (Ubuntu 22.04/24.04 example)

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y nginx ufw fail2ban git curl build-essential
# Node.js >= 22.5 (NodeSource or nvm; system-wide install recommended for the service)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo corepack enable && sudo corepack prepare pnpm@9.15.9 --activate
```

Create a dedicated service account and directories:

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin claudehost
sudo mkdir -p /opt/central-claude /var/lib/central-claude /var/log/central-claude
sudo chown -R claudehost:claudehost /opt/central-claude /var/lib/central-claude /var/log/central-claude
sudo chmod 700 /var/lib/central-claude
```

Never run the gateway, MCP bridge, or Claude CLI as root.

Directories:

| Path                                     | Purpose                                                          | Mode                |
| ---------------------------------------- | ---------------------------------------------------------------- | ------------------- |
| `/opt/central-claude`                    | Built application (read-only for `claudehost`)                   | 755                 |
| `/var/lib/central-claude`                | `CCP_DATA_DIR`: SQLite DB, transcripts, runtime dirs, IPC socket | 700                 |
| `/var/log/central-claude`                | Optional extra logs                                              | 700                 |
| `/etc/central-claude/central-claude.env` | Environment file (contains `CCP_OWNER_TOKEN`)                    | 640 root:claudehost |

## 3. Firewall and SSH

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 443/tcp
sudo ufw enable
sudo systemctl enable --now fail2ban
```

The gateway listens on `127.0.0.1:3000` only; Nginx terminates TLS on 443. Use key-only SSH and
disable password login. Keep port 3000 closed externally.

## 4. Install the application

Copy or clone the repository to a build location, then build:

```bash
cd /opt/central-claude            # or build elsewhere and rsync the built tree
sudo -u claudehost bash -c '
  corepack pnpm install --frozen-lockfile &&
  corepack pnpm -r run build
'
```

Required build outputs: `apps/server/dist`, `apps/local-agent/dist`, `apps/mcp-bridge/dist`,
`apps/vscode-extension/out`. The MCP bridge entry defaults to
`apps/mcp-bridge/dist/main.js`; verify the path works for the service account.

Or run `deployment/scripts/install-vps.sh` (installs files from this repo into `/opt/central-claude`,
creates directories and user, and prints next steps). Read the script first.

## 5. Claude Code CLI on the VPS

The Claude CLI was not present in the build environment of this repository. Verify the integration
on your VPS before relying on it:

```bash
sudo -iu claudehost
# Install the official Claude Code CLI using Anthropic's current instructions,
# then authenticate as the claudehost user with the owner's account.
claude --version
claude --help
bash /opt/central-claude/deployment/scripts/verify-claude-cli.sh /opt/central-claude
```

The script checks that the flags the runner relies on appear in `claude --help`:
`--print`, `--verbose`, `--input-format`, `--output-format`, `--strict-mcp-config`,
`--mcp-config`, `--allowedTools`, `--tools`.

- If all flags are present, the default invocation is used.
- If `--tools` is missing/different, either set `CCP_CLAUDE_DISABLE_BUILTIN_TOOLS=false` **and**
  configure the CLI's own permission settings so built-in tools (Bash/Edit/Read/Write/etc.) cannot
  be used, or add the correct flag via `CCP_CLAUDE_EXTRA_ARGS`.
- If stream-json event shapes differ in your CLI version, normalisation falls back to `raw` events
  for unknown shapes and logs stderr; check a real session before production use and pin the CLI
  version.
- CLI credentials live in the `claudehost` home/config directory and must never be copied into
  the repository, database, logs, or client machines.

See [SECURITY.md](../SECURITY.md) section 9 for the full verification checklist.

## 6. Environment file

Copy `deployment/config/central-claude.env.example` to
`/etc/central-claude/central-claude.env`, set a long random `CCP_OWNER_TOKEN`
(`openssl rand -hex 32`), and adjust limits. Key settings:

```ini
CCP_DATA_DIR=/var/lib/central-claude
CCP_HOST=127.0.0.1
CCP_PORT=3000
CCP_OWNER_TOKEN=<64-hex random>
CCP_TRUST_PROXY=1
CCP_LOG_LEVEL=info
CCP_CLAUDE_BIN=/usr/local/bin/claude
CCP_CLAUDE_MOCK=0
CCP_LOGIN_RATE_LIMIT=10
CCP_LOGIN_RATE_WINDOW_MS=300000
CCP_TRANSCRIPT_RETENTION_DAYS=30
CCP_AUDIT_RETENTION_DAYS=90
```

The file contains the admin token: mode `640 root:claudehost`. Never commit it. Keep
`CCP_OWNER_TOKEN` set in production: the website setup form requires it to create the first admin
account when requests arrive through Nginx, and it still protects `/api/admin/*`.

> The **owner admin API** (`/api/admin/*`) is protected by the owner token and denied publicly by
> the bundled Nginx config. Manage it via SSH (`curl http://127.0.0.1:3000/api/admin/...` with the
> bearer token, or the CLI commands as `claudehost`). The VS Code extension's "Revoke Device" admin
> command calls the gateway admin API from the client; if you need it remotely, open an SSH tunnel
> or an authenticated management path — do not expose `/api/admin/` to the internet.
>
> The **admin website** (`/admin`) is designed to be reached through Nginx and uses its own
> username/password accounts (see sections 8 and 9).

## 7. systemd

Install `deployment/systemd/central-claude-gateway.service`:

```bash
sudo cp deployment/systemd/central-claude-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now central-claude-gateway
sudo journalctl -u central-claude-gateway -f
```

The unit runs as `claudehost`, loads the env file, restarts on failure, and relies on kernel/OS
hardening basics (`NoNewPrivileges`, `PrivateTmp`). Adjust `ProtectSystem`/`ReadWritePaths` if your
layout differs. Upgrading the gateway restarts the service and stops running sessions; resume them
from VS Code afterwards.

## 8. TLS with Nginx

```bash
sudo cp deployment/nginx/central-claude.conf /etc/nginx/sites-available/central-claude.conf
sudo ln -s /etc/nginx/sites-available/central-claude.conf /etc/nginx/sites-enabled/
# Edit server_name and certificate paths
sudo nginx -t && sudo systemctl reload nginx
```

The bundled config:

- Redirects HTTP to HTTPS; `GET /` redirects to `/admin`.
- Terminates TLS (use certbot or your CA; TLS 1.2+ only).
- Proxies `/ws` with WebSocket upgrade headers and a long read timeout (heartbeats every 25 s
  keep it alive; set `proxy_read_timeout` ≥ 120 s).
- Proxies `/api/pair` and `/api/auth/login` publicly with per-IP `limit_req` zones
  (`ccp_pair`, `ccp_login`); return `429` when exceeded (the gateway has its own limiter too).
- Proxies the admin website at `/admin` and `/admin/` (which includes `/admin/api/*`).
- **Denies `/api/admin/`** and restricts `/health` to loopback/local addresses. Adjust only with
  an additional access-control layer (VPN, mTLS, IP allowlist).
- Sets `X-Forwarded-For`/`X-Forwarded-Proto` (required for `CCP_TRUST_PROXY=1` and for `Secure`
  admin cookies) and `client_max_body_size` above `CCP_MAX_BODY_BYTES` (2 MiB default).

Obtain certificates (example with certbot):

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d your.domain.example
```

### 8.1 Direct-IP access without a domain (optional, less secure)

If you do not have a domain/TLS certificate yet and want to reach the admin site by server IP:

1. Set `CCP_HOST=0.0.0.0` (and leave `CCP_PORT=3000`) in `/etc/central-claude/central-claude.env`,
   restart the gateway, and allow TCP 3000 only from your own IP in the firewall/security group
   (`ufw allow from <your-ip> to any port 3000 proto tcp`). Do **not** open 3000 to the internet.
2. Browse to `http://<server-ip>:3000/admin`. On first run, the setup form asks for
   `CCP_OWNER_TOKEN` as the setup token (because the gateway has a token configured and the request
   is not loopback). Create the first admin, then add user accounts.
3. In the VS Code extension, sign in with server URL `http://<server-ip>:3000`. The local agent
   only permits plain `http://` for loopback unless you set `CCP_ALLOW_INSECURE_HTTP=true` in the
   agent environment.

**Warning:** this is unencrypted HTTP — passwords, session cookies and admin data are visible on
the network path. Use it only on a trusted LAN or temporarily for testing with a firewall
allowlist, and move to Nginx TLS (or an SSH tunnel: `ssh -L 3000:127.0.0.1:3000 user@server`
then browse `http://127.0.0.1:3000/admin`) as soon as possible. With the safe default
`CCP_HOST=127.0.0.1`, port 3000 is not reachable from outside the VPS at all.

## 9. First admin account, pairing and smoke test

Bootstrap the first admin either through the website (`https://your.domain.example/admin` →
setup form, entering `CCP_OWNER_TOKEN` as the setup token) or from the CLI on the VPS:

```bash
# On the VPS (CLI fallback, also works when CCP_OWNER_TOKEN is unset)
sudo -iu claudehost
cd /opt/central-claude
set -a; . /etc/central-claude/central-claude.env; set +a
node apps/server/dist/cli.js account create admin --role admin --display-name "Server Owner" \
  --password '<at least 10 characters>'
# List accounts (never prints password hashes):
node apps/server/dist/cli.js account list
```

On the client (macOS/Windows), sign the agent in with that account (or create a separate user
account for each person from the admin website):

```bash
# Install dependencies/build once, or use a packaged build of apps/local-agent
node apps/local-agent/dist/cli.js run &          # or run as a background service
node apps/local-agent/dist/cli.js login --vps https://your.domain.example --username admin --password '<password>' --name "My Mac"
node apps/local-agent/dist/cli.js workspaces add "/path/to/project" --name "Project"
node apps/local-agent/dist/cli.js status
```

For the VS Code flow, open the Central Claude view and use the built-in **Sign in** card (server
URL, username, password, optional device name). The password is sent once to the local agent and
never stored client-side; only the revocable device credential is kept.

Pairing codes remain available as a fallback (legacy devices created this way have no account
owner and show up separately from account usage):

```bash
# On the VPS
node apps/server/dist/cli.js pairing-code --ttl 300
# On the client
node apps/local-agent/dist/cli.js pair --vps https://your.domain.example --code <CODE> --name "My Mac"
```

Pairing codes are single-use and expire (default 5 min, max 10 min). Use `--vps http://127.0.0.1:3000`
only for local development; remote URLs must be HTTPS unless you deliberately enable
`CCP_ALLOW_INSECURE_HTTP=true` on the agent for a direct-IP setup (section 8.1).

Then install the VS Code extension (development build: open `apps/vscode-extension` in VS Code
and press F5, or package with `vsce package`). Open the Central Claude activity bar view, sign in
or pair, register a folder, create a session, send a prompt, and confirm MCP tool calls appear in
the transcript. Open `/admin` to confirm the account, device, session and token usage appear
(usage may be marked "estimated" when the mock runner or CLI emits no usage fields).

## 10. Client installation notes

- **macOS:** run `central-agent` from a launchd user agent or a terminal. Credentials are stored
  in the login Keychain (`security` CLI, generic password service `central-claude-agent`, account
  = device ID). Keychain may prompt once for access; unlock the login keychain for headless use.
- **Windows:** run `central-agent` from a terminal or Task Scheduler. DPAPI (`ProtectedData`,
  `CurrentUser`) protects credentials; PowerShell must be available on `PATH`. The IPC socket is a
  named pipe when the gateway runs on Windows.
- **Loopback IPC:** port 43110 on `127.0.0.1`; a per-install token sits in
  `~/.central-claude-agent/ipc-token` (0600). The VS Code extension reads it. Do not expose the
  port or token to other users. Requests from browser origins are rejected.
- **Credential store fallback:** `CCP_CREDENTIAL_STORE=file` writes credentials to
  `~/.central-claude-agent/credentials/<deviceId>.credential` (0600) — development/testing only.
- No signed installers are bundled; build/package the agent and extension with your own tooling.

## 11. Upgrades

```bash
sudo systemctl stop central-claude-gateway
cd /opt/central-claude && sudo -u claudehost corepack pnpm install --frozen-lockfile && sudo -u claudehost corepack pnpm -r run build
sudo systemctl start central-claude-gateway
```

- SQLite migrations run automatically and additively at gateway start (existing v1.0 databases
  get `devices.user_id` plus `accounts`, `account_sessions`, `usage_events`; no data is dropped).
  Back up `metadata.sqlite` before upgrading anyway.
- Running Claude sessions stop on restart; use Resume in VS Code.
- After upgrading from v1.0, open `/admin` to create the first admin account (or use
  `central-server account create ... --role admin`); existing paired devices keep working and
  appear as unowned devices (`userId: null`).
- Re-run `verify-claude-cli.sh` whenever the Claude CLI is upgraded.
- Client upgrades: rebuild/redeploy the agent and VSIX. Protocol version is `1`; a breaking wire
  change bumps it and requires updating both sides.

## 12. Backup and restore

Back up (as `claudehost` or root with the service stopped, or use SQLite online backup):

- `/var/lib/central-claude/metadata.sqlite` (plus `-wal`/`-shm` if copied live — prefer
  `sqlite3 metadata.sqlite ".backup '/backup/metadata.sqlite'"` or stop the service first).
- `/var/lib/central-claude/logs/sessions/*.jsonl` if you want transcript history.
- `/etc/central-claude/central-claude.env` (contains the owner token) — store encrypted.
- **Do not** back up `/var/lib/central-claude/sessions/<id>` runtime dirs (transient, contain
  bridge tokens) or the gateway IPC socket.

Backups contain device credential **hashes**, scrypt password hashes, admin web session hashes
(12 h TTL), usage events, audit history and plaintext transcripts. Encrypt them and restrict
access.

Restore: stop the service, place `metadata.sqlite` (and optionally logs) into a fresh
`/var/lib/central-claude` owned by `claudehost` with mode 700, restore the env file, start the
service. Paired/signed-in devices keep working (same credential hashes); revoked devices stay
revoked; accounts and password hashes are preserved. Admin website sessions may still be valid
until their original expiry; reset an admin password if a backup leaks. If the DB is lost, all
devices must sign in or pair again and accounts must be recreated.

## 13. Uninstall / rotate

- Revoke a device before retiring a computer: `central-server devices revoke <deviceId>`, the
  admin website, or the owner admin API; the agent wipes its stored credential on
  `device.revoked`. Disable an account in the admin website (or `central-server account` is
  create/list/password only; use the website for disable/enable) to revoke all its devices and
  sign it out everywhere.
- `central-server devices rotate <deviceId>` prints a new credential once and invalidates the old
  hash; re-pair or re-provision the client out of band.
- To rotate the owner token, change `CCP_OWNER_TOKEN` in the env file and restart the service.
  Website admin sessions and account logins are unaffected; first-admin setup is only shown while
  no accounts exist.
