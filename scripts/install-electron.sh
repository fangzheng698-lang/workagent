#!/bin/bash
# Electron 二进制安装（国内网络专用）
#
# 背景：npm install electron 会额外下载 120MB+ 的 Chromium 二进制，
# 默认走 GitHub Release。国内直连实测会卡 20 分钟以上甚至失败。
#
# 本脚本做三件事：
#   1. 用国内镜像（华为云最快，实测 ~0.6MB/s，npmmirror ~0.27MB/s）
#   2. 优先复用 ~/Library/Caches/electron 里已下载的 zip（离线可装）
#   3. 装完立刻校验版本与内置 Node（必须 >= 22.19，Pi SDK 要求）

set -euo pipefail
VER="${1:-40.10.6}"
CACHE="$HOME/Library/Caches/electron"

echo "== 目标 Electron: $VER =="

# ① 缓存命中则直接复用（最快路径）
if [ -d "$CACHE" ]; then
  HIT=$(find "$CACHE" -name "electron-v${VER}-darwin-arm64.zip" 2>/dev/null | head -1)
  if [ -n "$HIT" ]; then
    echo "✅ 缓存命中：$HIT"
    echo "   （$(du -h "$HIT" | cut -f1)）— 无需下载"
  fi
fi

# ② 镜像配置检查
if grep -q "electron_mirror" .npmrc 2>/dev/null; then
  echo "✅ .npmrc 已配镜像：$(grep electron_mirror .npmrc | head -1)"
else
  echo "⚠️  .npmrc 未配镜像，可能会走 GitHub（很慢）"
fi

# ③ 安装
echo "== 开始安装 =="
npm install -D "electron@^${VER}" --no-audit --no-fund

# ④ 校验
BIN="node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -x "$BIN" ]; then
  echo "❌ 二进制不存在，安装失败"
  exit 1
fi

echo "== 校验 =="
env -u ELECTRON_RUN_AS_NODE "$BIN" --version
cat > /tmp/_ev.cjs <<'EOF'
console.log("electron:", process.versions.electron);
console.log("node:", process.versions.node);
const { globSync } = require("node:fs");
console.log("globSync（Pi SDK 需要）:", typeof globSync === "function" ? "OK" : "缺失");
EOF
env -u ELECTRON_RUN_AS_NODE "$BIN" /tmp/_ev.cjs 2>/dev/null | grep -E "electron:|node:|globSync"
