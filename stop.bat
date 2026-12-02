@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

if "%PORT%"=="" set PORT=3456
set "TARGET_PID="

if exist ".omnidesk.pid" (
  set /p TARGET_PID=<.omnidesk.pid
)

:: 如果 PID 文件不存在，则兜底按端口查找 server.js 进程
if "!TARGET_PID!"=="" (
  for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue; if ($p.CommandLine -match 'server\.js') { $c.OwningProcess } }"`) do set "TARGET_PID=%%i"
)

if "!TARGET_PID!"=="" (
  echo OmniDesk 当前未运行
  pause
  exit /b 0
)

taskkill /PID !TARGET_PID! /F >nul 2>nul
if errorlevel 1 (
  echo 进程 ^(PID: !TARGET_PID!^) 已不存在，已清理 PID 文件
) else (
  echo OmniDesk 已停止 ^(PID: !TARGET_PID!^)
)
del /f /q ".omnidesk.pid" >nul 2>nul
pause
