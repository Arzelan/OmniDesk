#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$DIR/.omnidesk.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "OmniDesk 当前未运行（未找到 PID 文件）"
  exit 0
fi

PID="$(cat "$PID_FILE")"
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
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
