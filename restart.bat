@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

if "%PORT%"=="" set PORT=3456

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 需要 Node.js 18+ 运行环境：https://nodejs.org
  echo.
  pause
  exit /b 1
)

set "TARGET_PID="
if exist ".omnidesk.pid" (
  set /p TARGET_PID=<.omnidesk.pid
)

if "!TARGET_PID!"=="" (
  for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue; if ($p.CommandLine -match 'server\.js') { $c.OwningProcess } }"`) do set "TARGET_PID=%%i"
)

if not "!TARGET_PID!"=="" (
  echo [OmniDesk] 正在停止旧服务 ^(PID: !TARGET_PID!^)...
  taskkill /PID !TARGET_PID! /F >nul 2>nul
  del /f /q ".omnidesk.pid" >nul 2>nul
  timeout /t 1 /nobreak >nul
) else (
  echo [OmniDesk] 当前未运行，直接启动新服务...
)

echo [OmniDesk] 正在启动服务...
node "%~dp0server.js" --daemon
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)

node "%~dp0server.js" --open-or-reload
if errorlevel 1 (
  echo [OmniDesk] 正在打开浏览器：http://127.0.0.1:%PORT%
  start "" "http://127.0.0.1:%PORT%"
)

echo.
echo [OmniDesk] 重启/启动已完成，可按任意键关闭此窗口。
pause
exit /b 0
