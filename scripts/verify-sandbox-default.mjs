/**
 * 沙箱默认档门禁（P0，2026-12-20）。
 *
 * ## 验什么
 *
 * 默认档从 "off" 改为"按平台"（darwin=seatbelt）后，三处必须同源：
 *   · electron/core/sandbox-policy.ts —— DEFAULT_SANDBOX_CONFIG.mode
 *   · electron/core/security-center.ts —— DEFAULT_SECURITY_CONFIG.sandbox 继承
 *   · src/pages/SettingsPage.tsx —— 探测文案的回退值（?? platformNativeMode）
 *
 * 任一处不同源，用户就会看到"没选过模式却显示未启用沙箱"，或反过来
 * 主进程已隔离而 UI 说裸跑 —— 两边说法不一致比都错更难排查。
 *
 * ## 为什么不用行为测试
 *
 * 默认值判据是 process.platform，门禁脚本与主进程同平台（darwin）跑，
 * 直接 import 断言真实值即可；SettingsPage 是渲染层 TSX，用源码级断言
 * （stripComments 后正则，见 verify-scope-ui 的同一套方法）。
 */

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as url from "node:url";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`✅ ${name}`);
  else { console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`); failures++; }
};

/** 去注释（/* * / 与 //），防止注释里的旧值让断言恒真。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/* ── ① 真实默认值（同平台直 import）── */
{
  const tmp = path.join(root, ".tmp", `sbx-default-${process.pid}.mjs`);
  execFileSync(
    path.join(root, "node_modules", "esbuild", "bin", "esbuild"),
    [path.join(root, "electron", "core", "sandbox-policy.ts"),
      "--format=esm", "--platform=node", "--outfile=" + tmp],
    { stdio: "pipe" },
  );
  const polMod = await import(url.pathToFileURL(tmp).href);
  const { DEFAULT_SANDBOX_CONFIG } = polMod;
  if (process.platform === "darwin") {
    check("darwin 默认 mode=seatbelt（开箱即隔离，对齐 WorkBuddy）",
      DEFAULT_SANDBOX_CONFIG.mode === "seatbelt",
      `实际 ${DEFAULT_SANDBOX_CONFIG.mode}`);
  } else {
    check("非 darwin 默认 mode=off（bwrap 要预装 / docker 太重）",
      DEFAULT_SANDBOX_CONFIG.mode === "off",
      `实际 ${DEFAULT_SANDBOX_CONFIG.mode}`);
  }
  check("failClosed 默认保持 true（自动启用绝不静默回落宿主）",
    DEFAULT_SANDBOX_CONFIG.failClosed === true);
}

/* ── ② 安全中心默认继承（结构化 clone，不是引用）── */
{
  const src = stripComments(readFileSync(path.join(root, "electron", "core", "security-center.ts"), "utf8"));
  check("DEFAULT_SECURITY_CONFIG.sandbox 来自 DEFAULT_SANDBOX_CONFIG（单一事实源）",
    /sandbox:\s*structuredClone\(DEFAULT_SANDBOX_CONFIG\)/.test(src));
}

/* ── ③ 设置页回退值与新默认同源 ── */
{
  const src = stripComments(readFileSync(path.join(root, "src", "pages", "SettingsPage.tsx"), "utf8"));
  check("SettingsPage 探测文案回退用 platformNativeMode（不再硬编码 off）",
    /sbxMode\s*=\s*sec\?\.sandbox\?\.mode\s*\?\?\s*platformNativeMode\s*\?\?\s*"off"/.test(src),
    "找不到 `?? platformNativeMode ?? \"off\"` 的回退链");
}

/* ── ④ seatbelt 探测保持"实际执行 --check"（环境受限时必须探出不可用）── */
{
  const src = stripComments(readFileSync(path.join(root, "electron", "core", "seatbelt-exec.ts"), "utf8"));
  check("probeSeatbelt 实际执行 --check（不靠文件存在判断）",
    /--check/.test(src) && /APPLY_OK/.test(src));
}

/* ── ⑤ describeIsolation 对 off 的描述仍如实（不能因为默认开了就改口）── */
{
  const src = stripComments(readFileSync(path.join(root, "electron", "core", "sandbox-exec.ts"), "utf8"));
  check("off 模式描述保留「未启用」如实口径",
    /未启用：命令直接在宿主执行/.test(src));
}

if (failures > 0) {
  console.error(`\n沙箱默认档门禁失败 ${failures} 项`);
  process.exit(1);
}
console.log("\n沙箱默认档门禁通过");
