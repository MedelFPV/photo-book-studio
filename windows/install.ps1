# Photo Book Studio installer for Windows. Double-click install.cmd (in the main folder), or run:
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows\install.ps1 [-NoClaude]
#  1. starts the local bridge when you sign in (http://127.0.0.1:8799, this computer only): Startup folder shortcut
#  2. adds "Photo Book Studio" to the Start menu and the desktop
#  3. adds the "photobook" MCP server to Claude Code, if Claude Code and uv are installed
# No administrator rights needed. Run it again after you move the folder. Remove everything with uninstall.cmd
param([switch]$NoClaude)
# "Continue": in Windows PowerShell 5.1, "Stop" turns any text a program writes to stderr into a fatal error.
# Every step checks its own result instead.
$ErrorActionPreference = "Continue"
$Repo = Split-Path -Parent $PSScriptRoot
$Ping = "http://127.0.0.1:8799/ping.gif"

function Up { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 $Ping | Out-Null; $true } catch { $false } }
function WaitUp { for ($i = 0; $i -lt 40; $i++) { if (Up) { return $true }; Start-Sleep -Milliseconds 250 }; $false }

# --- Python (the real one, not the Microsoft Store placeholder)
$Py = $null
foreach ($c in @(@("python"), @("py", "-3"), @("python3"))) {
  if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
  $args1 = @(); if ($c.Length -gt 1) { $args1 = $c[1..($c.Length - 1)] }
  try { $p = & $c[0] @args1 -c "import sys; print(sys.executable)" 2>$null } catch { $p = $null }
  if ($p -and (Test-Path $p.Trim())) { $Py = $p.Trim(); break }
}
if (-not $Py) {
  Write-Host "Python 3 is missing. Install it from https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), then run this again." -ForegroundColor Red
  exit 1
}
$PyW = Join-Path (Split-Path $Py) "pythonw.exe"
if (-not (Test-Path $PyW)) { $PyW = $Py }
Write-Host "Python: $Py"

$Chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $Chrome) { Write-Host "Note: Chrome or Edge was not found. The editor and the PDF export need one of them." -ForegroundColor Yellow }

# --- Pillow: thumbnails and HEIC photos
& $Py -c "import PIL" 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Host "• Pillow (makes thumbnails, reads HEIC photos)"
  & $Py -m pip install --user -q pillow pillow-heif
  if ($LASTEXITCODE -ne 0) { Write-Host "  pip failed. Photos still work, but HEIC photos will not show." -ForegroundColor Yellow }
}

$Shell = New-Object -ComObject WScript.Shell
function Shortcut($Path, $Target, $Arguments, $Icon) {
  $s = $Shell.CreateShortcut($Path)
  $s.TargetPath = $Target; $s.Arguments = $Arguments; $s.WorkingDirectory = $Repo
  if ($Icon) { $s.IconLocation = $Icon }
  $s.Save()
}

# --- 1. bridge at sign-in
Write-Host "• Bridge (starts when you sign in)"
$Startup = [Environment]::GetFolderPath("Startup")
Shortcut (Join-Path $Startup "Photo Book Studio bridge.lnk") $PyW "`"$Repo\server\bridge.py`"" $null
if (-not (Up)) { Start-Process -FilePath $PyW -ArgumentList "`"$Repo\server\bridge.py`"" -WorkingDirectory $Repo -WindowStyle Hidden }
if (WaitUp) { Write-Host "  running on http://127.0.0.1:8799" } else { Write-Host "  not answering yet. Log: $env:LOCALAPPDATA\PhotoBookStudio\Cache\bridge.log" -ForegroundColor Yellow }

# --- 2. app shortcuts
Write-Host "• Start menu and desktop shortcuts"
$Icon = "$Repo\windows\icon.ico"
Shortcut (Join-Path ([Environment]::GetFolderPath("Programs")) "Photo Book Studio.lnk") $PyW "`"$Repo\server\launch.py`"" $Icon
Shortcut (Join-Path ([Environment]::GetFolderPath("Desktop")) "Photo Book Studio.lnk") $PyW "`"$Repo\server\launch.py`"" $Icon

# --- 3. Claude Code
$Claude = Get-Command claude -ErrorAction SilentlyContinue
$Uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not $NoClaude -and $Claude -and $Uv) {
  Write-Host "• Claude Code MCP server `"photobook`""
  & claude mcp remove -s user photobook 2>$null | Out-Null
  & claude mcp add -s user photobook -- $Uv.Source run -q --no-project --with playwright --with pillow --with pillow-heif python "$Repo\mcp\photobook_mcp.py"
  Write-Host "  added. Start a new Claude Code session to use it."
} else {
  Write-Host "• Claude Code MCP server: skipped (needs the claude command and uv). See README.md, section `"Claude`"."
}
Write-Host "Done. Open `"Photo Book Studio`" from the Start menu or the desktop." -ForegroundColor Green
