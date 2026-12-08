@echo off
rem Removes Photo Book Studio (your books and PDFs stay).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\uninstall.ps1"
pause
