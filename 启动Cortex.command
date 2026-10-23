#!/bin/bash
# 双击启动 Cortex（macOS .command 文件，Finder 里可直接双击）
#
# 为什么需要它：在终端里用 `cmd &` 启动的应用，终端一关就会跟着退出
# （SIGHUP）。双击 .command 时系统会给它一个独立终端会话，关掉那个
# 终端窗口同样会杀掉应用 —— 所以这里再做一次 nohup 脱离。
#
# 只要不主动「退出应用」，窗口会一直留着。

cd "$(dirname "$0")" || exit 1

LOG="/tmp/cortex-app.log"

echo "════════════════════════════════════"
echo "  Cortex 启动器"
echo "════════════════════════════════════"
echo ""

# 已经在跑就不重复启动
if pgrep -f "Electron.app/Contents/MacOS/Electron" > /dev/null 2>&1; then
  echo "Cortex 已在运行。若没看到窗口，请在 Dock 里点它的图标。"
  echo ""
  echo "如需重启：先退出应用，再双击本文件。"
  read -r -p "按回车关闭此窗口…" _
  exit 0
fi

# 清理陈旧单实例锁（强杀后遗留，会导致新实例静默退出、日志全空）
UD="$HOME/Library/Application Support/cortex"
if [ -e "$UD/SingletonLock" ]; then
  LOCK_PID=$(readlink "$UD/SingletonLock" 2>/dev/null | sed 's/.*-//')
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    rm -f "$UD/SingletonLock" "$UD/SingletonCookie" "$UD/SingletonSocket"
    echo "已清理陈旧锁（PID $LOCK_PID）"
  fi
fi

echo "正在启动…（日志：$LOG）"
echo ""

nohup env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  ./node_modules/.bin/electron . --no-sandbox \
  > "$LOG" 2>&1 < /dev/null &
APP_PID=$!
disown 2>/dev/null || true

# 等一会确认真的起来了（而不是又静默退出）
sleep 6
if kill -0 "$APP_PID" 2>/dev/null; then
  echo "✅ 已启动（PID $APP_PID）"
  echo ""
  echo "窗口应该已经出现。若被其他窗口挡住，按 Cmd+Tab 切过去。"
  echo "关闭本终端窗口不会影响它。"
else
  echo "❌ 启动失败，进程已退出。日志最后 20 行："
  echo "────────────────────────────────"
  tail -20 "$LOG" 2>/dev/null || echo "(日志为空)"
  echo "────────────────────────────────"
fi

echo ""
read -r -p "按回车关闭此窗口…" _
