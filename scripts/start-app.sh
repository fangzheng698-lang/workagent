#!/usr/bin/env bash
# 启动 Cortex 桌面应用（开发态）。
#
# 为什么要这个脚本而不是直接 `electron .`：
#   1. 本机环境有 ELECTRON_RUN_AS_NODE=1，会让 Electron 退化成纯 Node
#      （process.type undefined、窗口不创建），必须 unset。
#   2. 受管环境里 Chromium 子进程沙箱 init 会失败（GPU/network service
#      反复崩溃），需要 --no-sandbox --disable-gpu。
#   3. 用二进制路径启动时 macOS 不认这是"用户点开的 app"，窗口会留在
#      后台。脚本里先激活已有实例，没有再启动。
set -euo pipefail
cd "$(dirname "$0")/.."

ELECTRON="node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
LOG="/tmp/cortex-app.log"

if [ ! -x "$ELECTRON" ]; then
  echo "❌ 找不到 Electron：$ELECTRON"
  echo "   先跑 npm install"
  exit 1
fi

# 已有实例就只激活，不重复开（多个窗口抢同一 userData 会互相踩设置）
#
# 匹配模式要小心：本机还有 WorkBuddy 自己的 Electron 进程，命令行里也含
# "MacOS/Electron"，用宽泛模式会误判成"已有实例"甚至误杀别的 app。
# 我们的实例命令行一定以 `Electron .` 形式出现（cwd 是项目根）。
is_running() {
  pgrep -f "MacOS/Electron \. --no-sandbox" >/dev/null 2>&1
}

if is_running; then
  echo "已有实例在跑，激活窗口…"
  osascript -e 'tell application "Electron" to activate' 2>/dev/null || true
  exit 0
fi

echo "启动 Cortex，日志：${LOG}"
(
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    "$ELECTRON" . --no-sandbox --disable-gpu >"$LOG" 2>&1 &
)

# 等窗口就绪：以日志出现 gateway 行（或 8 秒超时）为准
for _ in $(seq 1 40); do
  if grep -q "cerebro\] gateway" "$LOG" 2>/dev/null; then break; fi
  sleep 0.3
done
sleep 1

if is_running; then
  osascript -e 'tell application "Electron" to activate' 2>/dev/null || true
  echo "✅ 已启动"
  tail -1 "$LOG" 2>/dev/null || true
else
  echo "❌ 启动失败，日志："
  tail -20 "$LOG" 2>/dev/null
  exit 1
fi
