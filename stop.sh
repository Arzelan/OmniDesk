#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$DIR/.omnidesk.pid"
PORT="${PORT:-3456}"
PID=""

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
fi

# 若 PID 文件缺失，则按端口兜底查找运行 server.js 的进程
if [ -z "$PID" ] && command -v lsof >/dev/null 2>&1; then
  CANDIDATE="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  if [ -n "$CANDIDATE" ] && ps -p "$CANDIDATE" -o args= 2>/dev/null | grep -q "server\.js"; then
    PID="$CANDIDATE"
  fi
fi

if [ -z "$PID" ]; then
  echo "OmniDesk 当前未运行"
  exit 0
fi

if kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  sleep 0.4
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID" 2>/dev/null || true
  fi
  echo "OmniDesk 已停止 (PID: $PID)"
else
  echo "进程 (PID: $PID) 已不存在，已清理 PID 文件"
fi

rm -f "$PID_FILE"
