#!/bin/zsh
# Builds "/Applications/Photo Book Studio.app": a small launcher that opens the editor in its own Chrome window.
# Usage: build-app.sh [path to the repository]   (install.sh calls it)
set -e
HERE="${0:A:h}"
REPO="${1:-${HERE:h}}"
APP="${PBS_APP:-/Applications/Photo Book Studio.app}"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$HERE/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cat > "$APP/Contents/MacOS/PhotoBookStudio" <<SH
#!/bin/zsh
EDITOR_HTML="$REPO/editor/index.html"
SH
cat >> "$APP/Contents/MacOS/PhotoBookStudio" <<'SH'
URL="file://${EDITOR_HTML// /%20}"
if [[ ! -f "$EDITOR_HTML" ]]; then
  osascript -e 'display alert "Photo Book Studio" message "The editor folder was moved or deleted. Run install.sh again from its new place."' >/dev/null
  exit 1
fi
# live editor (bridge): Claude can edit the book with the photobook MCP
LIVE="http://127.0.0.1:8799/editor/index.html"
up() { curl -s -o /dev/null -m 1 "http://127.0.0.1:8799/ping.gif"; }
if ! up; then
  launchctl kickstart -k "gui/$(id -u)/com.photobookstudio.bridge" >/dev/null 2>&1
  for i in {1..20}; do up && break; sleep 0.25; done
fi
up && URL="$LIVE"
if [[ -d "/Applications/Google Chrome.app" ]]; then
  open -na "Google Chrome" --args --app="$URL"     # own window, no tabs or address bar
else
  open "$URL"
fi
SH
chmod +x "$APP/Contents/MacOS/PhotoBookStudio"
cat > "$APP/Contents/Info.plist" <<'PL'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Photo Book Studio</string>
  <key>CFBundleDisplayName</key><string>Photo Book Studio</string>
  <key>CFBundleIdentifier</key><string>io.github.photobookstudio</string>
  <key>CFBundleExecutable</key><string>PhotoBookStudio</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>2.0</string>
  <key>CFBundleVersion</key><string>3</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PL
codesign --force --sign - "$APP" >/dev/null 2>&1 || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP"
echo "  built $APP"
