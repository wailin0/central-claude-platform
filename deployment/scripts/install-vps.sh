#!/usr/bin/env bash
# Central Claude Platform - VPS install helper (Ubuntu/Debian style).
#
# Usage (from a checkout of this repository):
#   sudo bash deployment/scripts/install-vps.sh [/opt/central-claude]
#
# What it does:
#   - creates the `claudehost` service account and data/log directories
#   - copies the built application into /opt/central-claude (or the given directory)
#   - builds the workspace as claudehost if node_modules/dist are missing
#   - installs the systemd unit, env template (if absent) and Nginx site template
# It does NOT install Node/pnpm/Nginx/Claude CLI for you and does NOT start the service until
# you have reviewed the env file and TLS configuration. Read every step before running.
set -euo pipefail

APP_DIR="${1:-/opt/central-claude}"
SERVICE_USER="claudehost"
ENV_DIR="/etc/central-claude"
ENV_FILE="$ENV_DIR/central-claude.env"
DATA_DIR="/var/lib/central-claude"
LOG_DIR="/var/log/central-claude"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$(command -v node || true)"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi

if [ -z "$NODE_BIN" ]; then
  echo "Node.js not found on PATH. Install Node.js >= 22.5 first." >&2
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1 && ! command -v corepack >/dev/null 2>&1; then
  echo "pnpm/corepack not found. Enable corepack (corepack enable) or install pnpm 9." >&2
  exit 1
fi

echo "==> Creating service account and directories"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
mkdir -p "$APP_DIR" "$DATA_DIR" "$LOG_DIR" "$ENV_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR" "$LOG_DIR"
chmod 700 "$DATA_DIR" "$LOG_DIR"

echo "==> Copying repository to $APP_DIR"
if [ "$(realpath "$REPO_DIR")" != "$(realpath -m "$APP_DIR")" ]; then
  # Copy sources, lockfile and configs; exclude generated/build/VCS directories.
  rsync -a --delete \
    --exclude node_modules --exclude dist --exclude out --exclude coverage \
    --exclude .data --exclude .git \
    "$REPO_DIR/" "$APP_DIR/"
fi
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

echo "==> Building as $SERVICE_USER"
if [ -f "$APP_DIR/apps/server/dist/cli.js" ] && [ -f "$APP_DIR/apps/mcp-bridge/dist/main.js" ]; then
  echo "    Build outputs already present; skipping build (delete dist/ dirs to force a rebuild)."
else
  sudo -u "$SERVICE_USER" bash -lc "cd '$APP_DIR' && (command -v pnpm >/dev/null 2>&1 || corepack enable) && (pnpm install --frozen-lockfile && pnpm -r run build)"
fi

echo "==> Installing environment template"
if [ -f "$ENV_FILE" ]; then
  echo "    $ENV_FILE already exists; leaving it untouched."
else
  install -m 640 -o root -g "$SERVICE_USER" "$APP_DIR/deployment/config/central-claude.env.example" "$ENV_FILE"
  echo "    Created $ENV_FILE - EDIT IT (set CCP_OWNER_TOKEN, verify paths and Claude CLI path)."
fi

echo "==> Installing systemd unit"
install -m 644 "$APP_DIR/deployment/systemd/central-claude-gateway.service" /etc/systemd/system/central-claude-gateway.service
# Make sure the unit points at the actual node binary path.
sed -i "s|/usr/bin/node|$NODE_BIN|" /etc/systemd/system/central-claude-gateway.service
systemctl daemon-reload

echo "==> Installing Nginx site template"
if [ -d /etc/nginx/sites-available ]; then
  install -m 644 "$APP_DIR/deployment/nginx/central-claude.conf" /etc/nginx/sites-available/central-claude.conf
  if [ ! -L /etc/nginx/sites-enabled/central-claude.conf ]; then
    ln -s /etc/nginx/sites-available/central-claude.conf /etc/nginx/sites-enabled/central-claude.conf
  fi
  echo "    Installed /etc/nginx/sites-available/central-claude.conf (edit server_name/certs, then nginx -t)."
else
  echo "    Nginx sites-available not found; copy deployment/nginx/central-claude.conf manually."
fi

cat <<EOF

Next steps:
  1. Edit $ENV_FILE (owner token: openssl rand -hex 32; verify CCP_CLAUDE_BIN).
  2. Install and authenticate the Claude Code CLI as $SERVICE_USER, then run:
       sudo -iu $SERVICE_USER bash $APP_DIR/deployment/scripts/verify-claude-cli.sh $APP_DIR
  3. Edit /etc/nginx/sites-available/central-claude.conf (server_name, certificates), then:
       nginx -t && systemctl reload nginx
  4. Start the gateway and inspect logs:
       systemctl enable --now central-claude-gateway
       journalctl -u central-claude-gateway -f
  5. Issue the first pairing code:
       sudo -iu $SERVICE_USER bash -lc 'set -a; . $ENV_FILE; set +a; cd $APP_DIR && node apps/server/dist/cli.js pairing-code'
  6. See docs/DEPLOYMENT.md for client setup, backups and upgrades.
EOF
