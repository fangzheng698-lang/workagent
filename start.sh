#!/bin/bash
# 启动 Cortex（开发态，直接跑当前构建产物，跳过高耗时的 electron-builder 打包）
#
# 为什么要 nohup 脱离终端：
#   直接用 `./start.sh &` 后台跑，或把启动命令包在 `bash -c "... &"` 里时，
#   父 shell 一退出 SIGHUP 就会把 Electron 一起收掉 —— 症状是"窗口开了，
#   过几十秒自己没了"，而且日志里没有任何错误，极难判断是崩溃还是被回收
#   （实测踩到多次）。这里显式 nohup + 重定向 stdin，让它彻底脱离终端会话。
#
#   想让日志落盘：LOG=/tmp/cortex.log ./start.sh
#
# 为什么不用 release/*.app：
#   electron-builder 在本机会卡在解包/拷贝 279MB 的 Electron.app 阶段
#   （实测 17 分钟无进展）。而 dist2/ + dist-electron/ 已经是完整的
#   可运行产物，直接用 electron 加载项目根目录即可，效果完全一致。
#
# ⚠️ 本机环境有 ELECTRON_RUN_AS_NODE=1，会让 Electron 退化成纯 Node
#   （窗口不创建、require("electron") 拿到的是 npm 包路径字符串）。
#   所有启动命令都必须 env -u 掉它。
#
# ⚠️ 受限宿主里 Chromium 子进程沙箱 init 会失败（报
#   "sandbox initialization failed: Operation not permitted" 然后窗口不出现）。
#   必须显式关掉 Chromium 沙箱。这不影响本项目的安全边界 —— 本项目的
#   隔离靠 path-guard（会话工作区约束）与工具准入控制，不靠 Chromium 沙箱。

cd "$(dirname "$0")" || exit 1

echo "启动 Cortex…"
echo "  产物：dist2/（$(ls dist2/assets/*.css 2>/dev/null | head -1 | xargs basename 2>/dev/null)）"
echo "  主进程：dist-electron/main.js"

# ── 陈旧单实例锁清理 ──────────────────────────────────────────────
# 症状：启动后窗口一闪即逝（或干脆不出现），日志**一片空白**，无任何报错。
# 原因：SingletonLock 是符号链接，指向 "host-pid"。上次进程被 kill -9 /
#       SIGTERM 强杀时锁不会释放，新实例 requestSingleInstanceLock() 拿到
#       false → bootstrap.cjs 直接 app.quit() 退出，且不打印任何东西。
#       实测踩到：锁里记着已经不存在的 PID 21333。
# 处理：锁里的 PID 已不存在 → 判定为陈旧，删掉三个 Singleton* 链接。
UD="$HOME/Library/Application Support/cortex"
if [ -e "$UD/SingletonLock" ]; then
  LOCK_PID=$(readlink "$UD/SingletonLock" 2>/dev/null | sed 's/.*-//')
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "  清理陈旧单实例锁（PID $LOCK_PID 已不存在）"
    rm -f "$UD/SingletonLock" "$UD/SingletonCookie" "$UD/SingletonSocket"
  fi
fi
echo ""

if [ -n "$LOG" ]; then
  echo "  日志：$LOG"
  nohup env -u ELECTRON_RUN_AS_NODE \
    CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
    ./node_modules/.bin/electron . --no-sandbox "$@" \
    > "$LOG" 2>&1 < /dev/null &
else
  # 不给 LOG 时，stdout 本来就是 /dev/null —— 日志全丢，等于没有排查手段。
  # 改由主进程自己 tee 到固定文件（CEREBRO_LOG_FILE），比把整个 stdout
  # 重定向到文件更可控：它带启动横幅、能区分每次运行，且不会被二次打开截断。
  nohup env -u ELECTRON_RUN_AS_NODE \
    CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
    CEREBRO_LOG_FILE="${CEREBRO_LOG_FILE:-/tmp/cortex.log}" \
    ./node_modules/.bin/electron . --no-sandbox "$@" \
    > /dev/null 2>&1 < /dev/null &
  echo "  日志：${CEREBRO_LOG_FILE:-/tmp/cortex.log}（由主进程落盘）"
fi

# 把子进程从当前 shell 的作业表摘掉，避免脚本退出时连带 SIGHUP
disown 2>/dev/null || true
echo "已在后台启动（PID $!）。关闭此终端不会退出。"
