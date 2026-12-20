/**
 * 沙箱免审批路由门禁（P1，2026-12-20，对齐 WorkBuddy route:"sandbox"）。
 *
 * ## 验什么
 *
 * gateShell 的 approve 分支（本该弹卡的地方）必须按条件把命令改道
 * 沙箱执行：只有命令类工具 + 沙箱配置启用 + 通道探测可用。三个条件
 * 缺一个都不许放行 —— 少了"工具判断"会把文件工具也免审，少了
 * "探测可用"会在沙箱起不来时把命令放到宿主（最坏安全态）。
 *
 * 同时验证**顺序**：deny 硬底线 / 语义闸 / debugNoApproval 必须在
 * 路由之前 —— 免审批路由绝不能吞掉拒绝类判定。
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

const src = readFileSync(path.join(root, "electron", "pi-runtime.ts"), "utf8");
const stripped = stripComments(src);

/* ── ① 路由入口存在且条件完备 ── */
{
  /**
   * approve 分支是"落到底"的隐式分支（没有显式 if approve），
   * 锚点用分支内独有代码：`const id = callId || \`gate-\``。
   * 审计字符串 route:"sandbox" 是路由块本体。
   */
  const approveIdx = stripped.indexOf("const id = callId || `gate-");
  const routeIdx = stripped.indexOf('沙箱内执行免审批');
  check("gateShell approve 分支内存在沙箱路由（route:\"sandbox\"）",
    approveIdx > 0 && routeIdx > approveIdx,
    `approveIdx=${approveIdx} routeIdx=${routeIdx}`);

  const seg = stripped.slice(approveIdx, routeIdx + 500);
  check("只对命令类工具放行（bash/powershell），文件工具不在路由范围",
    /tool === "bash" \|\| tool === "powershell"/.test(seg));
  check("放行前必须探测通道可用（await this.sandboxRouteUsable）",
    /await this\.sandboxRouteUsable\(\)/.test(seg));
  check("审计带 route:\"sandbox\" 与实际 mode（事后能回答为什么没弹卡）",
    seg.includes('route:"sandbox"') && /mode=\$\{this\.securityCfg\.sandbox\?\.mode\}/.test(seg));
}

/* ── ② 顺序：拒绝类判定与测试模式必须在路由之前 ── */
{
  const denyIdx = stripped.indexOf("命中审批规则");
  const debugIdx = stripped.indexOf("debugNoApproval) {");
  const routeIdx = stripped.indexOf('沙箱内执行免审批');
  check("deny 规则拦截在沙箱路由之前（免审批绝不吞拒绝）", denyIdx > 0 && denyIdx < routeIdx);
  check("debugNoApproval（测试模式）在沙箱路由之前", debugIdx > 0 && debugIdx < routeIdx);
  const semIdx = stripped.indexOf("命令语义闸已拒绝");
  check("命令语义闸拒绝在 gateShell 主链（内建硬底线不被路由绕过）", semIdx > 0);
}

/* ── ③ 探测实现的行为契约 ── */
{
  const usIdx = stripped.indexOf("private async sandboxRouteUsable");
  check("sandboxRouteUsable 实现存在", usIdx > 0);
  const seg = stripped.slice(usIdx, usIdx + 3200);
  check("off 模式直接不可用（裸跑没有免批资格）", /!mode \|\| mode === "off"/.test(seg));
  check("探测结果有缓存（热路径不反复拉子进程）", /sandboxRouteProbe && Date\.now\(\) - this\.sandboxRouteProbe\.at/.test(seg));
  check("SESSION_HOST 回程不做本地探测（utilityProcess 在 Chromium 沙箱内必失败）",
    /CEREBRO_SESSION_HOST === "1"/.test(seg));
  check("docker 探测要求镜像在本地（缺镜像不路由，避免执行层 pull 拖死）",
    /probeImage\(cfg\.image\)/.test(seg));
  check("seatbelt 探测复用 probeSeatbelt（实际执行 --check）", /probeSeatbelt\(\)\.ok/.test(seg));
}

if (failures > 0) {
  console.error(`\n沙箱免审批路由门禁失败 ${failures} 项`);
  process.exit(1);
}
console.log("\n沙箱免审批路由门禁通过");
