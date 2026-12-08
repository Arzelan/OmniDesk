#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PORT="${PORT:-3456}"
PID_FILE="$DIR/.omnidesk.pid"

# 1. 静默停止旧进程（如存在）
PID=""
if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
fi
if [ -z "$PID" ] && command -v lsof >/dev/null 2>&1; then
  CANDIDATE="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  if [ -n "$CANDIDATE" ] && ps -p "$CANDIDATE" -o args= 2>/dev/null | grep -q "server\.js"; then
    PID="$CANDIDATE"
  fi
fi
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  echo "[OmniDesk] 正在停止旧服务 (PID: $PID)..."
  kill "$PID" 2>/dev/null || true
  sleep 0.5
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi

# 2. 启动新服务
echo "[OmniDesk] 正在启动新服务..."
node "$DIR/server.js" --daemon

# 3. 已有页面时自动刷新（由 SharedWorker 凭新 bootId 原地刷新），无页面时才新开浏览器
URL="http://127.0.0.1:$PORT"
if ! node "$DIR/server.js" --open-or-reload; then
  if [ "$(uname)" = "Darwin" ] && command -v open >/dev/null 2>&1; then
    (open "$URL" >/dev/null 2>&1 &)
  elif { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } && command -v xdg-open >/dev/null 2>&1; then
    (xdg-open "$URL" >/dev/null 2>&1 &)
  fi
fi
