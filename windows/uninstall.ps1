# Removes the bridge autostart, the shortcuts and the Claude Code MCP entry. Your books, photos and PDFs are not touched.
$Repo = Split-Path -Parent $PSScriptRoot
Get-CimInstance Win32_Process -Filter "Name like 'python%'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*server\bridge.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Remove-Item -Force -ErrorAction SilentlyContinue `
  (Join-Path ([Environment]::GetFolderPath("Startup")) "Photo Book Studio bridge.lnk"), `
  (Join-Path ([Environment]::GetFolderPath("Programs")) "Photo Book Studio.lnk"), `
  (Join-Path ([Environment]::GetFolderPath("Desktop")) "Photo Book Studio.lnk")
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "$env:LOCALAPPDATA\PhotoBookStudio"
if (Get-Command claude -ErrorAction SilentlyContinue) { & claude mcp remove -s user photobook 2>$null | Out-Null }
Write-Host "Removed. Your books and PDFs stay in Documents\Photo Book Studio."
Write-Host "Settings and the last autosave stay in: $env:APPDATA\PhotoBookStudio (delete that folder too if you want)."
