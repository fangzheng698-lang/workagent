#!/bin/bash
# Cerebro Desktop 验证门禁
#
# 分段的必要性：连续启动多个 import pi-coding-agent 的进程在本机沙箱里
# 会被 SIGTERM（实测），所以每段必须能独立重跑。
#
#   bash verify.sh type    类型检查（app + electron + preload）+ preload 改名
#   bash verify.sh unit    纯函数单元测试（前缀识别 / 路径守卫 / 设置合并）
#   bash verify.sh runtime Pi SDK 真实建 session + 工具集 + 路径守卫
#   bash verify.sh ui      UI 结构校验（Playwright + 进程内路由）
#   bash verify.sh e2e     真实 Electron 窗口端到端（能力层 + 页面可达）
#   bash verify.sh pack    打包成 dmg 并验证产物结构
#   bash verify.sh all     依次跑五段（可能被沙箱打断，优先分段跑）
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

run_unit() {
  node --test scripts/unit.test.mjs || FAILED=1
}

run_pack() {
  # 打包不是"能出文件"就算过：必须验证产物里真的有运行所需的东西。
  # 之前 build.files 漏了 config/models.json —— 出包能成功，
  # 但装上去一启动就报"找不到 provider 描述"，这种问题只有验产物才能发现。
  #
  # ⚠️ 这条链路依赖"不挂载卷"的 dmg 生成方式（scripts/make-dmg.mjs）。
  # electron-builder 自己的 dmg 阶段要挂载可写卷并往 /Volumes 删临时文件，
  # 在受管宿主里会被文件策略拒（见脚本头注释）。
  npm run pack:dmg || { echo "打包失败"; FAILED=1; return; }
  node scripts/verify-package.mjs || FAILED=1
  node scripts/verify-packaged-app.mjs || FAILED=1
}

case "$PART" in
  type)    step "typecheck"; run_type ;;
  unit)    step "单元测试"; run_unit ;;
  runtime) step "Pi Runtime 真实性"; run_runtime ;;
  ui)      step "UI 结构"; run_ui ;;
  e2e)     step "Electron 端到端"; run_e2e ;;
  pack)    step "打包验证"; run_pack ;;
  all)
    step "1/5 typecheck"; run_type
    step "2/5 单元测试"; run_unit
    step "3/5 Pi Runtime"; run_runtime
    step "4/5 UI 结构"; run_ui
    step "5/5 Electron 端到端"; run_e2e
    ;;
  *) echo "用法: bash verify.sh [type|unit|runtime|ui|e2e|pack|all]"; exit 2 ;;
esac

echo
if [ "$FAILED" -eq 0 ]; then echo "全部通过。"; else echo "有失败项，见上方 ❌。"; fi
exit "$FAILED"
