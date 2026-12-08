#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PORT="${PORT:-3456}"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 18+ (https://nodejs.org)"
  exit 1
fi

# 1. 检测并启动后台服务（如已开机自启运行中，自动复用已有服务，绝不重复启动）
node "$DIR/server.js" --daemon

# 2. 检查是否已注册开机自启：未注册时交互询问一次，已注册直接提示并放行
node "$DIR/server.js" --autostart-prompt

# 3. 检测是否已有打开的工作台页面：有则自动刷新现有页面，无才打开新标签页
URL="http://127.0.0.1:$PORT"
if ! node "$DIR/server.js" --open-or-reload; then
  if [ "$(uname)" = "Darwin" ] && command -v open >/dev/null 2>&1; then
    (open "$URL" >/dev/null 2>&1 &)
  elif { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } && command -v xdg-open >/dev/null 2>&1; then
    (xdg-open "$URL" >/dev/null 2>&1 &)
  fi
fi
