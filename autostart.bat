@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ is required: https://nodejs.org
  pause
  exit /b 1
)
node "%~dp0server.js" --autostart-menu
exit /b 0
