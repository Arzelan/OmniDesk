@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=3456
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ is required: https://nodejs.org
  pause
  exit /b 1
)
node "%~dp0server.js" --daemon
if errorlevel 1 (
  pause
  exit /b 1
)
node "%~dp0server.js" --autostart-prompt
node "%~dp0server.js" --open-or-reload
if errorlevel 1 (
  start "" "http://127.0.0.1:%PORT%"
)
timeout /t 2 >nul
exit /b 0
