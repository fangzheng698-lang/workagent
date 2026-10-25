/**
 * 技能使用信号 —— 真实链路门禁。
 *
 * ## 这一轮要证明的核心命题
 *
 * "技能清单每轮都注入" ≠ "技能被使用了"。绝大多数看起来能做淘汰统计的
 * 实现都栽在这里：把注入当使用，于是每个技能都是高频，信号完全失效。
 *
 * 所以本脚本的判据只有一个：**模型真的 `read` 了某个 SKILL.md 之后，
 * skill-usage.jsonl 里才出现那条命中**。
 *
 * 四组断言：
 *   1. 初始态：没有命中记录（清单注入了但没人读）
 *   2. 引导模型真实加载一个技能 → 出现对应命中记录
 *   3. 统计接口能读出这条命中（不是只写了文件）
 *   4. 淘汰建议里**不**把刚用过的技能列为死重
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const USAGE_FILE = path.join(
  os.homedir(),
  "CerebroWorkspace/tenant-east-gov/_conversations/skill-usage-gate/.cerebro/skill-usage.jsonl",
);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const readUsageLines = () => {
  if (!fs.existsSync(USAGE_FILE)) return [];
  return fs
    .readFileSync(USAGE_FILE, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
};

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve("."), "--enable-logging"],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);

/* 干净起步：删掉本会话的历史统计，避免上一轮残留干扰断言 */
fs.rmSync(USAGE_FILE, { force: true });

await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "skill-usage-gate", trust: "partial" }),
);
await win.waitForTimeout(1200);

/* ── 1. 初始态：清单注入了但没有任何命中 ── */
const info0 = await win.evaluate(() => window.cerebro.skillUsage());
check("统计接口可用", info0?.ok === true, info0?.error ?? "");
console.log(`   初始：${info0?.summary}`);
check("初始无命中记录（注入 ≠ 使用）", readUsageLines().length === 0,
  `实际 ${readUsageLines().length} 条`);
check("可见技能数 > 0（证明清单确实注入了）", (info0?.visible ?? 0) > 0, `visible=${info0?.visible}`);

/* ── 2. 引导模型真实加载一个技能 ── */
/**
 * 用一句话直接点名让它读文件 —— 这里验的是"采集链路通不通"，
 * 不是"模型会不会自己想起来用技能"（后者是技能 description 质量的问题）。
 */
/**
 * 直接钉死这个技能：它是本机真实存在、且编码域可见的自建技能。
 * 不按 available[0] 取 —— 顺序不稳定会让断言偶尔指向另一个文件。
 */
const TARGET_SKILL = "tool-capability-mismatch-diagnosis";
const targetFile = path.join(
  os.homedir(),
  "Library/Application Support/cortex/agent/skills/tool-capability-mismatch-diagnosis/SKILL.md",
);
await win.evaluate(
  (p) => window.cerebro.prompt(`请用 read 工具读一下这个文件，然后把它的第一行标题原样回给我：${p}`),
  targetFile,
);
await win.waitForTimeout(20000);

const lines = readUsageLines();
check("产生了命中记录", lines.length > 0, `usage 文件里 ${lines.length} 条`);
const hit = lines.find((l) => l.name === TARGET_SKILL);
check("命中的技能名正确（目录名）", Boolean(hit), JSON.stringify(lines.map((l) => l.name)));
check("命中记录了真实路径", Boolean(hit?.path?.endsWith("SKILL.md")), hit?.path ?? "");
check("命中记录了当前域", Array.isArray(hit?.domains), JSON.stringify(hit?.domains));

/* ── 3. 统计接口能读出这条命中 ── */
const info1 = await win.evaluate(() => window.cerebro.skillUsage());
const u = (info1?.usages ?? []).find((x) => x.name === TARGET_SKILL);
check("统计接口读出命中次数 >= 1", (u?.hits ?? 0) >= 1, `hits=${u?.hits}`);
console.log(`   使用后：${info1?.summary}`);

/* ── 4. 刚用过的技能不能被列为死重 ── */
const flagged = (info1?.candidates ?? []).find(
  (c) => c.name === TARGET_SKILL && c.action === "delete",
);
check("刚用过的技能未被建议删除", !flagged, flagged?.reason ?? "");

/* ── 5. 零命中的技能应被列出（这才是淘汰机制的价值） ── */
const neverUsed = (info1?.candidates ?? []).filter((c) => c.hits === 0);
check("零命中技能被列为淘汰候选", neverUsed.length > 0, `候选 ${neverUsed.length} 个`);
if (neverUsed.length) {
  console.log(`   零命中样例：${neverUsed.slice(0, 3).map((c) => c.name).join(", ")}`);
}

try {
  app.process()?.kill("SIGKILL");
} catch {
  /* 已退出 */
}
await app.close().catch(() => undefined);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
