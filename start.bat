@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

if "%PORT%"=="" set PORT=3456
if not exist "logs" mkdir logs

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+ ^(https://nodejs.org^)
  pause
  exit /b 1
)

:: 1. 检查 PID 文件记录的进程是否仍在运行
if exist ".omnidesk.pid" (
  set /p OLD_PID=<.omnidesk.pid
  if not "!OLD_PID!"=="" (
    tasklist /FI "PID eq !OLD_PID!" 2>nul | find "!OLD_PID!" >nul
    if not errorlevel 1 (
      echo OmniDesk 已在运行中 ^(PID: !OLD_PID!^)
      echo 访问地址: http://127.0.0.1:%PORT%
      start "" "http://127.0.0.1:%PORT%"
      exit /b 0
    )
  )
)

:: 2. 兜底检查端口是否已被占用（防止 PID 文件丢失导致重复启动报错）
set "PORT_PID="
set "PORT_CMD="
for /f "usebackq tokens=1,2 delims=|" %%a in (`powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue; Write-Output ($c.OwningProcess.ToString() + '|' + ($p.CommandLine -replace '\|',' ')) }"`) do (
  set "PORT_PID=%%a"
  set "PORT_CMD=%%b"
)

if not "!PORT_PID!"=="" (
  echo !PORT_CMD! | find /i "server.js" >nul
  if not errorlevel 1 (
    echo !PORT_PID!>.omnidesk.pid
    echo OmniDesk 已在后台运行 ^(PID: !PORT_PID!^)，已恢复 PID 记录
    echo 访问地址: http://127.0.0.1:%PORT%
    start "" "http://127.0.0.1:%PORT%"
    exit /b 0
  ) else (
    echo [错误] 端口 %PORT% 已被其他程序占用 ^(PID: !PORT_PID!^)
    echo 占用命令: !PORT_CMD!
    echo 建议: 关闭占用程序，或在命令行执行 set PORT=3457 ^&^& start.bat 更换端口
    pause
    exit /b 1
  )
)

:: 3. 后台启动 Node.js 服务
set "NEW_PID="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$p = Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%CD%' -RedirectStandardOutput '%CD%\logs\server.log' -RedirectStandardError '%CD%\logs\server.err.log' -WindowStyle Hidden -PassThru; $p.Id"`) do set "NEW_PID=%%i"

if "!NEW_PID!"=="" (
  echo [错误] 启动 Node.js 进程失败，请检查环境或 logs\server.err.log
  pause
  exit /b 1
)

echo !NEW_PID!>.omnidesk.pid
timeout /t 1 /nobreak >nul

tasklist /FI "PID eq !NEW_PID!" 2>nul | find "!NEW_PID!" >nul
if errorlevel 1 (
  echo [错误] OmniDesk 启动后异常退出，错误信息如下：
  if exist "logs\server.err.log" type "logs\server.err.log"
  del /f /q ".omnidesk.pid" >nul 2>nul
  pause
  exit /b 1
)

echo OmniDesk 启动成功 ^(PID: !NEW_PID!^)
echo 访问地址: http://127.0.0.1:%PORT%
echo 数据文件: %CD%\data\models.json
start "" "http://127.0.0.1:%PORT%"
