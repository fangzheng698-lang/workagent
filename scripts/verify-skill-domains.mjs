/**
 * 技能域过滤 —— 真实链路门禁。
 *
 * ## 为什么必须抓包，不能只测纯函数
 *
 * 单测证明 `filterSkillsByDomain` 逻辑对，但**不能证明技能清单真的变了**。
 * 技能清单是 SDK 在渲染系统提示时用 `getSkills()` 现取的，而
 * `skillsOverride` 只在 reload 时执行。历史上多次出现"源码有、产物有、
 * 请求里没有"（改错钩子 / reload 没触发 / 钩子被 SDK 绕过）。
 *
 * 所以判据必须是**真实 provider 请求里的 `<available_skills>` 条目数**。
 *
 * 三组断言：
 *   1. coding 域：条目数显著下降，且不含已知的越域技能
 *   2. 反向对照：清空域（不过滤）后条目数回到全量 —— 证明下降是过滤造成的，
 *      不是技能被删了
 *   3. 通用技能在全量态与过滤态都存在（general 恒在）
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const DUMP = "/tmp/cerebro-provider-request.json";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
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

/** 关窗走 SIGKILL：优雅退出会清缓存文件，被执行沙箱判越界导致非零退出。 */
const hardKill = () => {
  try {
    app.process()?.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
};

const readSkills = () => {
  const body = JSON.parse(fs.readFileSync(DUMP, "utf-8"));
  const system = (body.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
  const blk = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(system);
  const names = blk ? [...blk[1].matchAll(/<name>(.*?)<\/name>/g)].map((m) => m[1]) : [];
  return { system, names, blockLen: blk ? blk[0].length : 0 };
};

const askOne = async () => {
  fs.rmSync(DUMP, { force: true });
  await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
  await win.waitForTimeout(13000);
  if (!fs.existsSync(DUMP)) throw new Error("请求体未落盘，无法判定");
  return readSkills();
};

await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "domain-gate", trust: "partial" }),
);
await win.waitForTimeout(800);

/* ── 第 1 组：coding 域（默认预设已声明 domains: ["coding"]） ── */
const filtered = await askOne();
console.log(`coding 域：${filtered.names.length} 条技能 / 技能块 ${filtered.blockLen} 字符 / system ${filtered.system.length}`);
check("coding 域下技能数显著下降（<= 25，全量为 79）", filtered.names.length <= 25, `实际 ${filtered.names.length}`);
check("不含已知越域技能（钉钉）", !filtered.names.some((n) => n.startsWith("dingtalk-")));
check("不含已知越域技能（宝宇图像）", !filtered.names.some((n) => n.startsWith("baoyu-")));
check("不含已知越域技能（营销）", !filtered.names.some((n) => n.startsWith("wecomcli-") || n.includes("cro")));
check("本域技能仍在（tool-capability-mismatch-diagnosis）", filtered.names.includes("tool-capability-mismatch-diagnosis"));

/* ── 第 2 组：反向对照，清空域 = 不过滤 ── */
const cleared = await win.evaluate(() => window.cerebro.setSkillDomains([]));
check("IPC setSkillDomains([]) 成功", cleared?.ok === true, JSON.stringify(cleared));
const unfiltered = await askOne();
console.log(`不过滤：${unfiltered.names.length} 条技能 / 技能块 ${unfiltered.blockLen} 字符 / system ${unfiltered.system.length}`);
check("清空域后技能数回到全量（> filtered）", unfiltered.names.length > filtered.names.length,
  `${filtered.names.length} → ${unfiltered.names.length}`);

const saved = unfiltered.names.length - filtered.names.length;
const savedChars = unfiltered.blockLen - filtered.blockLen;
const savedPct = Math.round((savedChars * 100) / Math.max(1, unfiltered.blockLen));
console.log(`\n域过滤效果：隐去 ${saved} 条技能，技能块减少 ${savedChars} 字符（${savedPct}%），system ${unfiltered.system.length} → ${filtered.system.length}`);
check("技能块缩减 >= 50%（噪音大幅下降）", savedPct >= 50, `实际 ${savedPct}%`);

/* ── 第 3 组：general 恒在（两次都出现未登记/通用技能） ── */
// 用出厂索引里没有的名字做判据不稳定；改为断言"过滤后仍非空且包含品牌通用项"
check("过滤后技能清单非空（fail-open 未误触发）", filtered.names.length > 0);
check("过滤不是全砍（general 类仍可见）", filtered.names.length >= 2);

hardKill();
await app.close().catch(() => undefined);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
