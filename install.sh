#!/usr/bin/env bash
# Photo Book Studio installer for macOS and Linux. (Windows: double-click install.cmd)
#  1. starts the local bridge at login (http://127.0.0.1:8799, this computer only)
#     macOS: LaunchAgent. Linux: an autostart entry of your desktop session.
#  2. adds the app: macOS "/Applications/Photo Book Studio.app"; Linux "Photo Book Studio" in the app menu
#  3. adds the "photobook" MCP server to Claude Code, if Claude Code and uv are installed (skip with --no-claude)
# Run it again after you move this folder. Remove everything with ./uninstall.sh
set -e
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY="$(command -v python3 || true)"
OS="$(uname)"
PING="http://127.0.0.1:8799/ping.gif"

up() { "$PY" -c "import urllib.request as u; u.urlopen('$PING', timeout=1)" >/dev/null 2>&1; }
wait_up() { for _ in $(seq 1 40); do up && return 0; sleep 0.25; done; return 1; }

if [[ -z "$PY" ]]; then
  [[ "$OS" == "Darwin" ]] && echo "python3 is missing. Install the Xcode Command Line Tools: xcode-select --install" \
    || echo "python3 is missing. Install it, e.g.: sudo apt install python3"
  exit 1
fi

if [[ "$OS" == "Darwin" ]]; then
  LABEL="com.photobookstudio.bridge"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  LOGS="$HOME/Library/Logs/PhotoBookStudio"
  [[ -d "/Applications/Google Chrome.app" ]] || echo "Note: Google Chrome is not in /Applications. The editor and the PDF export need Chrome (or Edge / Brave)."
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
  wait_up && echo "  running on http://127.0.0.1:8799" || echo "  not answering yet, see $LOGS/bridge.log"
  echo "• App"
  zsh "$REPO/macos/build-app.sh" "$REPO"
  OPEN_HINT="Open \"Photo Book Studio\" from Applications or Spotlight."

elif [[ "$OS" == "Linux" ]]; then
  APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  AUTO="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
  LOGS="${XDG_CACHE_HOME:-$HOME/.cache}/photobookstudio"
  mkdir -p "$APPS" "$AUTO" "$LOGS"
  CHROME=""
  for c in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable brave-browser; do
    command -v "$c" >/dev/null && { CHROME="$c"; break; }
  done
  [[ -n "$CHROME" ]] || echo "Note: no Chrome / Chromium / Edge found. The editor and the PDF export need one of them."
  if ! "$PY" -c "import PIL" 2>/dev/null; then
    echo "• Pillow (makes thumbnails, reads HEIC photos)"
    "$PY" -m pip install --user -q pillow pillow-heif 2>/dev/null \
      || echo "  could not install it with pip. Install it with your package manager, e.g.: sudo apt install python3-pil"
  fi
  command -v zenity >/dev/null || command -v kdialog >/dev/null || "$PY" -c "import tkinter" 2>/dev/null \
    || echo "Note: no file dialog tool found (zenity, kdialog or python3-tk). The editor will ask you to type paths."

  echo "• Bridge (starts with your desktop session)"
  cat > "$AUTO/photobookstudio-bridge.desktop" <<DT
[Desktop Entry]
Type=Application
Name=Photo Book Studio bridge
Exec="$PY" "$REPO/server/bridge.py" --log "$LOGS/bridge.log"
NoDisplay=true
X-GNOME-Autostart-enabled=true
DT
  if ! up; then
    nohup "$PY" "$REPO/server/bridge.py" >>"$LOGS/bridge.log" 2>&1 &
    disown || true
  fi
  wait_up && echo "  running on http://127.0.0.1:8799" || echo "  not answering yet, see $LOGS/bridge.log"

  echo "• App menu entry"
  cat > "$APPS/photobookstudio.desktop" <<DT
[Desktop Entry]
Type=Application
Name=Photo Book Studio
Comment=Make photobooks
Exec="$PY" "$REPO/server/launch.py"
Icon=$REPO/linux/photobookstudio.png
Terminal=false
Categories=Graphics;Photography;
DT
  command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" >/dev/null 2>&1 || true
  OPEN_HINT="Open \"Photo Book Studio\" from your app menu, or run: $PY \"$REPO/server/launch.py\""
else
  echo "This installer is for macOS and Linux. On Windows, double-click install.cmd."
  exit 1
fi

if [[ "$1" != "--no-claude" ]] && command -v claude >/dev/null && command -v uv >/dev/null; then
  echo "• Claude Code MCP server \"photobook\""
  claude mcp remove -s user photobook >/dev/null 2>&1 || true
  claude mcp add -s user photobook -- "$(command -v uv)" run -q --no-project --with playwright --with pillow \
    --with pillow-heif python "$REPO/mcp/photobook_mcp.py"
  echo "  added. Start a new Claude Code session to use it."
else
  echo "• Claude Code MCP server: skipped (needs the claude command and uv). See README, section \"Claude\"."
fi
echo "Done. $OPEN_HINT"
