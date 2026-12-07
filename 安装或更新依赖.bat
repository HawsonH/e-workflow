@echo off
rem Installs/updates npm deps, Playwright's Chromium, and builds the web console once.
rem Run this the first time, or again after package.json changes. Add -SkipBrowser to skip Chromium.
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
echo.
pause
