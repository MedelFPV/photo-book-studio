#!/bin/zsh
# Photo Book Studio installer (macOS).
#  1. starts the local bridge at login (LaunchAgent, http://127.0.0.1:8799, this Mac only)
#  2. builds "/Applications/Photo Book Studio.app" (opens the editor in its own Chrome window)
#  3. adds the "photobook" MCP server to Claude Code, if Claude Code and uv are installed (skip with --no-claude)
# Run it again after you move this folder. Remove everything with ./uninstall.sh
set -e
REPO="${0:A:h}"
LABEL="com.photobookstudio.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGS="$HOME/Library/Logs/PhotoBookStudio"
PY="$(command -v python3 || true)"

[[ "$(uname)" == "Darwin" ]] || { echo "Photo Book Studio's installer is for macOS."; exit 1; }
[[ -n "$PY" ]] || { echo "python3 is missing. Install the Xcode Command Line Tools: xcode-select --install"; exit 1; }
[[ -d "/Applications/Google Chrome.app" ]] || echo "Note: Google Chrome is not in /Applications. The editor works best in Chrome."

echo "• Bridge (LaunchAgent $LABEL)"
mkdir -p "$HOME/Library/LaunchAgents" "$LOGS"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$PY</string><string>$REPO/server/bridge.py</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOGS/bridge.log</string>
  <key>StandardErrorPath</key><string>$LOGS/bridge.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
for i in {1..40}; do curl -s -o /dev/null -m 1 "http://127.0.0.1:8799/ping.gif" && break; sleep 0.25; done
curl -s -o /dev/null -m 1 "http://127.0.0.1:8799/ping.gif" && echo "  running on http://127.0.0.1:8799" || echo "  not answering yet, see $LOGS/bridge.log"

echo "• App"
zsh "$REPO/macos/build-app.sh" "$REPO"

if [[ "$1" != "--no-claude" ]] && command -v claude >/dev/null && command -v uv >/dev/null; then
  echo "• Claude Code MCP server \"photobook\""
  claude mcp remove -s user photobook >/dev/null 2>&1 || true
  claude mcp add -s user photobook -- "$(command -v uv)" run -q --no-project --with playwright python "$REPO/mcp/photobook_mcp.py"
  echo "  added. Start a new Claude Code session to use it."
else
  echo "• Claude Code MCP server: skipped (needs the claude CLI and uv). See README."
fi
echo "Done. Open \"Photo Book Studio\" from Applications or Spotlight."
