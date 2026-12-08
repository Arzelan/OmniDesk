@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=3456

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 需要 Node.js 18+ 运行环境：https://nodejs.org
  echo.
  pause
  exit /b 1
)

node "%~dp0server.js" --daemon
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)

node "%~dp0server.js" --autostart-prompt
node "%~dp0server.js" --open-or-reload
if errorlevel 1 (
  echo [OmniDesk] 正在打开浏览器：http://127.0.0.1:%PORT%
  start "" "http://127.0.0.1:%PORT%"
)

echo.
echo [OmniDesk] 启动流程已完成，可按任意键关闭此窗口。
pause
exit /b 0
