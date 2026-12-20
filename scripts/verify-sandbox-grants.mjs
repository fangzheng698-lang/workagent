/**
 * per-op 授权动态发放门禁（P2，2026-12-20，对齐 WorkBuddy extension token）。
 *
 * ## 验什么
 *
 * 审批通过的会话外路径必须进入沙箱强制层（seatbelt profile / docker
 * mounts），否则出现"文件工具写通过了、bash 读它却被沙箱拦"的自相矛盾。
 *
 * 关键契约：
 *   · 授权落在**运行时副本**（runtimeMounts），绝不写回 settings ——
 *     会话级授权固化成持久配置就是越权；
 *   · currentSandboxConfig 是唯一并入点 —— sandboxed-bash / ! 命令 /
 *     profile / docker 全链吃同一份，不另开旁路；
 *   · 触发条件是 landed === target（真写会话外）—— 被改写进 worktree
 *     的写根本没落到会话外，不该发授权；
 *   · 粒度是 dirname —— bash 改写目录内任意路径，按文件发授权无效。
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`✅ ${name}`);
  else { console.error(`❌ ${name}${detail ? ` — ${detail}` : ""}`); failures++; }
};

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const rtSrc = stripComments(readFileSync(path.join(root, "electron", "pi-runtime.ts"), "utf8"));

/* ── ① 运行时挂载与唯一并入点 ── */
{
  check("runtimeMounts 会话字段存在", /private runtimeMounts: MountRule\[\] = \[\];/.test(rtSrc));
  const curIdx = rtSrc.indexOf("currentSandboxConfig(): ReturnType<() => SandboxConfig>");
  const curSeg = rtSrc.slice(curIdx, curIdx + 600);
  check("currentSandboxConfig 并入 runtimeMounts（全链唯一生效点）",
    curSeg.includes("runtimeMounts") && curSeg.includes("mounts: [...(base.mounts ?? []), ...this.runtimeMounts]"),
    "并入逻辑缺失");
  check("空授权时返回原配置（不每次拷贝）", curSeg.includes("runtimeMounts.length === 0"));
}

/* ── ② 发放实现：去重 + 审计 + dirname 粒度 ── */
{
  const gIdx = rtSrc.indexOf("private grantSandboxMount");
  check("grantSandboxMount 实现存在", gIdx > 0);
  const seg = rtSrc.slice(gIdx, gIdx + 1400);
  check("授权前 realpath 去重（重复审批不堆叠规则）",
    /runtimeMounts\.some\(\(m\) => path\.resolve\(m\.path\) === norm\)/.test(seg));
  check("写授权 = write+delete 双开（seatbelt profile 的语义要求）",
    /write: true, delete: true/.test(seg));
  check("发放时写安全审计（事后能回答授权怎么来的）",
    /securityAudit\(\{/.test(seg) && seg.includes("per-op 授权"));
}

/* ── ③ 触发点：真写会话外才发放 ── */
{
  const trigIdx = rtSrc.indexOf("if (landed === target) {");
  check("external 审批分支存在授权触发（landed === target 守卫）", trigIdx > 0);
  const seg = rtSrc.slice(trigIdx, trigIdx + 500);
  check("触发调用 grantSandboxMount(dirname(target))",
    seg.includes("grantSandboxMount(path.dirname(target)") && seg.includes("会话外授权"));
}

/* ── ③′ ! 命令路径不旁路运行时授权 ── */
{
  check("! 命令路径走 currentSandboxConfig()（不直接读 securityCfg.sandbox 漏授权）",
    !rtSrc.includes("const sbx = this.securityCfg.sandbox;") &&
    /const sbx = this\.currentSandboxConfig\(\);/.test(rtSrc),
    "! 命令路径仍直接读 securityCfg");
}

/* ── ④ 不落盘契约 ── */
{
  const stSrc = stripComments(readFileSync(path.join(root, "electron", "core", "settings-store.ts"), "utf8"));
  check("settings-store 不读 runtimeMounts（授权不固化进持久配置）",
    !stSrc.includes("runtimeMounts"));
  const polSrc = stripComments(readFileSync(path.join(root, "electron", "core", "sandbox-policy.ts"), "utf8"));
  check("sandbox-policy 无运行时授权字段（挂载语义仍由 MountRule 承担）",
    !polSrc.includes("runtimeMounts"));
}

/* ── ⑤ 下游吃同一份配置 ── */
{
  const sbSrc = stripComments(readFileSync(path.join(root, "electron", "core", "sandboxed-bash.ts"), "utf8"));
  check("模型 bash 沙箱配置来自 deps.sandboxConfig()（即 currentSandboxConfig）",
    /sandboxConfig\(\)/.test(sbSrc));
  const profSrc = stripComments(readFileSync(path.join(root, "electron", "core", "seatbelt-profile.ts"), "utf8"));
  check("seatbelt profile 吃 cfg.mounts（授权路径随之进 profile）",
    /mounts: cfg\.mounts \?\? \[\]/.test(profSrc));
}

if (failures > 0) {
  console.error(`\nper-op 授权门禁失败 ${failures} 项`);
  process.exit(1);
}
console.log("\nper-op 授权门禁通过");
