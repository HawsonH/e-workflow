@echo off
rem Starts the web console (http://127.0.0.1:8787) and opens it in the browser.
rem Extra arguments are passed on, e.g.: -Port 8788 -NoBrowser
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
ping -n 4 127.0.0.1 >nul
