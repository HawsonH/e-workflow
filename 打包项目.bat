@echo off
rem 把项目打成压缩包，方便拷到别的机器部署。生成的 zip 包含"一键部署脚本"，不含 node_modules 等运行数据。
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\package.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
echo.
pause
