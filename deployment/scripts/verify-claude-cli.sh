#!/usr/bin/env bash
# Verify that the installed Claude Code CLI supports the flags used by the gateway runner.
#
# Usage:
#   sudo -iu claudehost bash /opt/central-claude/deployment/scripts/verify-claude-cli.sh [appDir]
#   CCP_CLAUDE_BIN=/path/to/claude .../verify-claude-cli.sh
#
# Exits 0 when all required flags are present in `claude --help`, 1 otherwise.
# This script never reads or prints Claude credentials.

set -euo pipefail

APP_DIR="${1:-/opt/central-claude}"
CLAUDE_BIN="${CCP_CLAUDE_BIN:-claude}"

if ! command -v "$CLAUDE_BIN" >/dev/null 2>&1; then
  echo "ERROR: Claude CLI not found: $CLAUDE_BIN" >&2
  echo "Install the official Claude Code CLI and authenticate as the service user first." >&2
  exit 1
fi

echo "Claude CLI: $(command -v "$CLAUDE_BIN")"
echo "Version:    $("$CLAUDE_BIN" --version 2>&1 | head -n 1 || true)"
echo

HELP_TEXT="$("$CLAUDE_BIN" --help 2>&1 || true)"
if [ -z "$HELP_TEXT" ]; then
  echo "ERROR: '$CLAUDE_BIN --help' produced no output." >&2
  exit 1
fi

REQUIRED_FLAGS=(
  "--print"
  "--verbose"
  "--input-format"
  "--output-format"
  "--strict-mcp-config"
  "--mcp-config"
  "--allowedTools"
)

MISSING=0
for flag in "${REQUIRED_FLAGS[@]}"; do
  if printf '%s\n' "$HELP_TEXT" | grep -q -- "$flag"; then
    echo "OK      $flag"
  else
    echo "MISSING $flag"
    MISSING=1
  fi
done

# --tools is used to disable built-in tools (CCP_CLAUDE_DISABLE_BUILTIN_TOOLS=true).
if printf '%s\n' "$HELP_TEXT" | grep -q -- "--tools"; then
  echo "OK      --tools (built-in tool restriction can be passed on the command line)"
else
  echo "MISSING --tools"
  echo "        Set CCP_CLAUDE_DISABLE_BUILTIN_TOOLS=false and restrict built-in tools via"
  echo "        the CLI's own permission settings, or add the supported flag to"
  echo "        CCP_CLAUDE_EXTRA_ARGS. Do not leave built-in tools enabled."
  MISSING=1
fi

echo
if [ -f "$APP_DIR/apps/mcp-bridge/dist/main.js" ]; then
  echo "OK      MCP bridge built at $APP_DIR/apps/mcp-bridge/dist/main.js"
else
  echo "MISSING $APP_DIR/apps/mcp-bridge/dist/main.js (run 'pnpm -r run build')"
  MISSING=1
fi

echo
echo "Expected runner invocation (see apps/server/src/sessions/runner.ts):"
echo "  $CLAUDE_BIN --print --verbose --input-format stream-json --output-format stream-json \\"
echo "    --strict-mcp-config --mcp-config <sessionDir>/session-mcp.json \\"
echo "    --allowedTools mcp__local-workspace__<tools...> [--tools \"\"] [extra args]"
echo
echo "After verifying flags, run a real session from VS Code and confirm:"
echo "  - Claude can call only mcp__local-workspace__* tools, not Bash/Read/Write."
echo "  - stream-json assistant/result events appear in the transcript."
echo "  - MCP tool calls reach the local agent (visible in the extension transcript)."
echo "  - Pin this CLI version and re-run this script after every upgrade."
echo

if [ "$MISSING" -ne 0 ]; then
  echo "RESULT: verification FAILED - review the missing items above before production use."
  exit 1
fi
echo "RESULT: all checked flags are present in this CLI's help output."
