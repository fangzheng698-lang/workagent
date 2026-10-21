#!/bin/bash
# Cerebro Desktop 验证门禁
#
# 分段的必要性：连续启动多个 import pi-coding-agent 的进程在本机沙箱里
# 会被 SIGTERM（实测），所以每段必须能独立重跑。
#
#   bash verify.sh type    类型检查（app + electron + preload）+ preload 改名
#   bash verify.sh runtime Pi SDK 真实建 session + 工具集 + 路径守卫
#   bash verify.sh ui      UI 结构校验（Playwright + 进程内路由）
#   bash verify.sh e2e     真实 Electron 窗口端到端（能力层 + 页面可达）
#   bash verify.sh all     依次跑四段（可能被沙箱打断，优先分段跑）
#
# ⚠️ type 段末尾必须跑 fix-preload.mjs：
# 它把 preload.js 改名为 preload.cjs（type:module 下 preload 必须是 CJS）。
# 漏掉这一步的症状是窗口能开、但 window.cerebro 永远停在上一个版本 ——
# 表现为"页面某块永远没数据"，且类型检查全绿。2026-10-21 踩过一次。

set -uo pipefail
PART="${1:-all}"
FAILED=0

step() { echo; echo "== $1 =="; }

run_type() {
  ./node_modules/.bin/tsc -b --pretty || { echo "typecheck 失败"; FAILED=1; return; }
  node scripts/fix-preload.mjs || { echo "preload 改名失败"; FAILED=1; return; }
  echo "typecheck ok（0 error）+ preload.cjs 已同步"
}

run_runtime() {
  node scripts/verify-runtime.mjs || FAILED=1
}

run_ui() {
  npx vite build --outDir dist2 --emptyOutDir >/dev/null 2>&1 || { echo "构建失败"; FAILED=1; return; }
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/Library/Caches/ms-playwright}" \
    node scripts/verify-ui.mjs || FAILED=1
}

run_e2e() {
  # e2e 会真的开窗口，必须用当前 dist2 + dist-electron 产物。
  # 不在这里重编：产物应由前面的 type/ui 段产出，避免"门禁自己编一份新的"。
  if [ ! -d dist2 ] || [ ! -f dist-electron/preload.cjs ]; then
    echo "缺少 dist2 或 dist-electron/preload.cjs —— 先跑 bash verify.sh type 和 ui"
    FAILED=1; return
  fi
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/Library/Caches/ms-playwright}" \
    node scripts/electron-e2e.mjs || FAILED=1
}

case "$PART" in
  type)    step "typecheck"; run_type ;;
  runtime) step "Pi Runtime 真实性"; run_runtime ;;
  ui)      step "UI 结构"; run_ui ;;
  e2e)     step "Electron 端到端"; run_e2e ;;
  all)
    step "1/4 typecheck"; run_type
    step "2/4 Pi Runtime"; run_runtime
    step "3/4 UI 结构"; run_ui
    step "4/4 Electron 端到端"; run_e2e
    ;;
  *) echo "用法: bash verify.sh [type|runtime|ui|e2e|all]"; exit 2 ;;
esac

echo
if [ "$FAILED" -eq 0 ]; then echo "全部通过。"; else echo "有失败项，见上方 ❌。"; fi
exit "$FAILED"
