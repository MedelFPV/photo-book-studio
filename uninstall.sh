#!/bin/zsh
# Removes the LaunchAgent, the app and the Claude Code MCP entry. Your books and photos are not touched.
LABEL="com.photobookstudio.bridge"
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "/Applications/Photo Book Studio.app" "$HOME/Library/Caches/PhotoBookStudio" "$HOME/Library/Logs/PhotoBookStudio"
command -v claude >/dev/null && claude mcp remove -s user photobook >/dev/null 2>&1 || true
echo "Removed. Your books stay in ~/Documents/Photo Book Studio."
