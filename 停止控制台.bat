@echo off
rem Stops the web console. Asks first if runs or live sessions are active; add -Force to skip.
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
ping -n 4 127.0.0.1 >nul
