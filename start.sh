#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$DIR/.omnidesk.pid"
LOG_DIR="$DIR/logs"
LOG_FILE="$LOG_DIR/server.log"
PORT="${PORT:-3456}"

mkdir -p "$LOG_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 18+ (https://nodejs.org)"
  exit 1
fi

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE")"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "OmniDesk 已在运行中 (PID: $OLD_PID)"
    echo "访问地址: http://127.0.0.1:$PORT"
    exit 0
  else
    rm -f "$PID_FILE"
  fi
fi

nohup env PORT="$PORT" node "$DIR/server.js" </dev/null >>"$LOG_FILE" 2>&1 &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"

sleep 0.6
if kill -0 "$NEW_PID" 2>/dev/null; then
  echo "OmniDesk 启动成功 (PID: $NEW_PID)"
  echo "访问地址: http://127.0.0.1:$PORT"
  echo "数据文件: $DIR/data/models.json"
  echo "日志文件: $LOG_FILE"
  if [ -n "${DISPLAY:-}" ] || [ "$(uname)" = "Darwin" ]; then
    if command -v open >/dev/null 2>&1; then
      (open "http://127.0.0.1:$PORT" >/dev/null 2>&1 &)
    elif command -v xdg-open >/dev/null 2>&1; then
      (xdg-open "http://127.0.0.1:$PORT" >/dev/null 2>&1 &)
    fi
  fi
else
  echo "[错误] 启动失败，请查看日志: $LOG_FILE"
  rm -f "$PID_FILE"
  exit 1
fi
