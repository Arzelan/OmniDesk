#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PORT="${PORT:-3456}"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 18+ (https://nodejs.org)"
  exit 1
fi

# 复用 server.js --daemon 完成端口探测、PID 恢复、后台守护启动与就绪等待
node "$DIR/server.js" --daemon

# 在桌面环境（macOS / Linux X11 / Wayland）自动打开浏览器
URL="http://127.0.0.1:$PORT"
if [ "$(uname)" = "Darwin" ] && command -v open >/dev/null 2>&1; then
  (open "$URL" >/dev/null 2>&1 &)
elif { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } && command -v xdg-open >/dev/null 2>&1; then
  (xdg-open "$URL" >/dev/null 2>&1 &)
fi
