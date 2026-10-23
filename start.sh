#!/bin/bash
# 启动 Cortex（开发态，直接跑当前构建产物，跳过高耗时的 electron-builder 打包）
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
echo ""

exec env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  ./node_modules/.bin/electron . --no-sandbox "$@"
