#!/bin/bash
# 编译 cortex-seatbelt 到 out/seatbelt/。
#
# 为什么不加签名：本阶段只验证「apply 与 exec 在同一进程内能否成立」。
# 签名（对齐 WorkBuddy 的 Developer ID + hardened runtime）是分发需求，
# 不影响 seatbelt 能否 apply —— 实测未签名的二进制造样能调 sandbox_init。
# 真要发布时在这里加 codesign，别提前引入证书依赖。
set -euo pipefail

cd "$(dirname "$0")/.."
SRC="native/seatbelt/cortex-seatbelt.c"
OUTDIR="out/seatbelt"
OUT="$OUTDIR/cortex-seatbelt"

mkdir -p "$OUTDIR"

# -O2：这是每次命令执行都要跑的热路径
# -Wall -Wextra：私有 API 声明容易写错签名，让编译器帮忙盯
clang -O2 -Wall -Wextra -o "$OUT" "$SRC"

echo "已编译：$OUT"
"$OUT" --check >/dev/null 2>&1 && echo "  自检：本环境可 apply seatbelt" \
  || echo "  自检：本环境无法 apply（退出码 $?，常见于在已有沙箱内运行；非编译问题）"
