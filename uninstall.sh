#!/usr/bin/env bash
# Removes the bridge autostart, the app and the Claude Code MCP entry (macOS, Linux).
# Your books, photos and PDFs are not touched.
if [[ "$(uname)" == "Darwin" ]]; then
  LABEL="com.photobookstudio.bridge"
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
  rm -rf "/Applications/Photo Book Studio.app" "$HOME/Library/Caches/PhotoBookStudio" "$HOME/Library/Logs/PhotoBookStudio"
  SETTINGS="$HOME/Library/Application Support/PhotoBookStudio"
else
  pkill -f "server/bridge.py" >/dev/null 2>&1 || true
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/photobookstudio-bridge.desktop" \
        "${XDG_DATA_HOME:-$HOME/.local/share}/applications/photobookstudio.desktop"
  rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/photobookstudio"
  SETTINGS="${XDG_CONFIG_HOME:-$HOME/.config}/photobookstudio"
fi
command -v claude >/dev/null && claude mcp remove -s user photobook >/dev/null 2>&1 || true
echo "Removed. Your books and PDFs stay in your Documents folder (Photo Book Studio)."
echo "Settings and the last autosave stay in: $SETTINGS (delete that folder too if you want)."
