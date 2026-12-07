@echo off
rem Pulls the latest approved code from GitHub and rebuilds the console.
rem Optional: 一键更新项目.bat -Proxy http://127.0.0.1:7897
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\update.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
echo.
pause
