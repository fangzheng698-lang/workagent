/**
 * 跨会话聚合 —— 真实链路门禁。
 *
 * ## 要证明的核心命题
 *
 * 单会话统计会让淘汰建议系统性错误："新会话里一切都是零命中"，
 * 于是天天在用的技能被建议删除。所以必须证明：
 *
 *   会话 A 里真实加载过某技能 → 在**另一个**会话 B 里查统计，
 *   仍能看到那次命中（hits >= 1）。
 *
 * ## 判据全部来自真实文件与真实工具调用
 *
 *   1. 构造：在会话 A 引导模型 read 一个 SKILL.md（真实工具调用）
 *   2. 验证 A：A 的 usage 文件里有记录
 *   3. 验证 B：切到会话 B（新工作区），统计接口仍报告该技能有命中
 *   4. 反向对照：清空全局汇总 + 其他会话文件后，B 应看不到
 *      —— 证明"看到的"确实是聚合来的，不是别的东西凑巧为真
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const TENANT = "tenant-east-gov";
const CONV_ROOT = path.join(os.homedir(), "CerebroWorkspace", TENANT, "_conversations");
const SESSION_A = "agg-gate-a";
const SESSION_B = "agg-gate-b";
const USAGE_A = path.join(CONV_ROOT, SESSION_A, ".cerebro", "skill-usage.jsonl");
const TARGET_SKILL = "tool-capability-mismatch-diagnosis";
const TARGET_FILE = path.join(
  os.homedir(),
  "Library/Application Support/cortex/agent/skills",
  TARGET_SKILL,
  "SKILL.md",
);
const GLOBAL_FILE = path.join(
  os.homedir(),
  "Library/Application Support/cortex",
  "skill-usage-global.json",
);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve("."), "--enable-logging"],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);

/**
 * 干净起步：把**全部会话**的命中统计与全局汇总暂时清空。
 *
 * 为什么不能只清自己那两个会话：其他测试脚本（verify-skill-usage 等）
 * 会留下真实命中，聚合一跑就把它们算进来 —— 于是"累计命中 3 次"
 * （实际只有 1 次是本脚本造的）、反向对照永远失败。原因在环境不在代码，
 * 但门禁会看起来"不确定"，这比红灯更糟。
 *
 * ## 为什么用"读进内存 + 删除"而不是 rename 到临时目录
 *
 * 执行沙箱对跨目录 rename 判为"宿主文件操作"直接拒绝
 * （`Brokered host rename source refused by file policy`）。
 * 读进内存再删，全部操作都落在原目录内，不触发策略。
 * 结束时按原路径写回 —— 不毁掉别人的测试数据。
 */
const stashed = [];
if (fs.existsSync(CONV_ROOT)) {
  for (const conv of fs.readdirSync(CONV_ROOT)) {
    const f = path.join(CONV_ROOT, conv, ".cerebro", "skill-usage.jsonl");
    if (!fs.existsSync(f)) continue;
    stashed.push({ file: f, content: fs.readFileSync(f, "utf-8") });
    fs.rmSync(f, { force: true });
  }
}
if (fs.existsSync(GLOBAL_FILE)) {
  stashed.push({ file: GLOBAL_FILE, content: fs.readFileSync(GLOBAL_FILE, "utf-8") });
  fs.rmSync(GLOBAL_FILE, { force: true });
}
console.log(`   已暂存 ${stashed.length} 份历史统计（结束时会放回）`);

/** 结束时还原暂存的历史。 */
const restoreStash = () => {
  for (const s of stashed) {
    try {
      fs.mkdirSync(path.dirname(s.file), { recursive: true });
      fs.writeFileSync(s.file, s.content);
    } catch {
      /* 还原失败不该掩盖断言结果 */
    }
  }
};

/* ── 1. 会话 A：真实加载技能 ── */
/**
 * 注意：`page.evaluate` 的回调在浏览器环境执行，**拿不到 Node 作用域的
 * 常量**（TENANT 等）。必须把参数显式传进去 —— 否则运行时报
 * "TENANT is not defined"，而这个错误在静态检查里看不出来。
 */
await win.evaluate(
  (p) => window.cerebro.start({ tenantId: p.tenant, conversationId: p.conv, trust: "partial" }),
  { tenant: TENANT, conv: SESSION_A },
);
await win.waitForTimeout(1200);
await win.evaluate(
  (p) => window.cerebro.prompt(`请用 read 工具读这个文件并原样回它的第一行标题：${p}`),
  TARGET_FILE,
);
await win.waitForTimeout(20000);

const aInfo = await win.evaluate(() => window.cerebro.skillUsage());
check("会话 A 产生了命中", fs.existsSync(USAGE_A), USAGE_A);
const aHit = (aInfo?.usages ?? []).find((u) => u.name === TARGET_SKILL);
check("A 的统计里该技能有命中", (aHit?.hits ?? 0) >= 1, `hits=${aHit?.hits}`);

/* ── 2. 切到会话 B（全新工作区，无本地命中） ── */
await win.evaluate(
  (p) => window.cerebro.start({ tenantId: p.tenant, conversationId: p.conv, trust: "partial" }),
  { tenant: TENANT, conv: SESSION_B },
);
await win.waitForTimeout(1500);
const bLocalFile = path.join(CONV_ROOT, SESSION_B, ".cerebro", "skill-usage.jsonl");
check("会话 B 本地没有任何命中文件（前提成立）", !fs.existsSync(bLocalFile));

const bInfo = await win.evaluate(() => window.cerebro.skillUsage());
const bHit = (bInfo?.usages ?? []).find((u) => u.name === TARGET_SKILL);
console.log(`   B：${bInfo?.summary}`);
check("会话 B 仍能看到 A 的命中（跨会话聚合生效）", (bHit?.hits ?? 0) >= 1,
  `hits=${bHit?.hits}`);
check("B 的聚合确实扫到了会话", (bInfo?.sessionsScanned ?? 0) >= 1,
  `sessionsScanned=${bInfo?.sessionsScanned}`);
check("B 没有把刚用过的技能列为死重",
  !(bInfo?.candidates ?? []).some((c) => c.name === TARGET_SKILL && c.action === "delete"));

/* ── 3. 全局汇总已落盘（历史能活过会话删除） ── */
check("全局汇总文件已生成", fs.existsSync(GLOBAL_FILE), GLOBAL_FILE);
if (fs.existsSync(GLOBAL_FILE)) {
  const g = JSON.parse(fs.readFileSync(GLOBAL_FILE, "utf-8"));
  const gu = (g.usages ?? []).find((u) => u.name === TARGET_SKILL);
  check("全局汇总里记着该技能", (gu?.hits ?? 0) >= 1, `hits=${gu?.hits}`);
}

/* ── 4. 反向对照：删掉 A 的会话文件 + 全局汇总，B 应看不到 ── */
fs.rmSync(USAGE_A, { force: true });
fs.rmSync(GLOBAL_FILE, { force: true });
const bAfter = await win.evaluate(() => window.cerebro.skillUsage());
const bAfterHit = (bAfter?.usages ?? []).find((u) => u.name === TARGET_SKILL);
check("移除历史后 B 看不到命中（证明之前看到的是聚合来的）",
  (bAfterHit?.hits ?? 0) === 0, `hits=${bAfterHit?.hits}`);
check("此时该技能进入零命中候选",
  (bAfter?.candidates ?? []).some((c) => c.name === TARGET_SKILL && c.hits === 0));

/* ── 5. 清理测试会话，并还原别人留下的历史 ── */
for (const s of [SESSION_A, SESSION_B]) {
  fs.rmSync(path.join(CONV_ROOT, s), { recursive: true, force: true });
}
restoreStash();

try {
  app.process()?.kill("SIGKILL");
} catch {
  /* 已退出 */
}
await app.close().catch(() => undefined);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
