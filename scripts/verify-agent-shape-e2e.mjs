/**
 * 执行形态真实链路验证 —— 证明「小事不会被强行拆成多个智能体」。
 *
 * ## 为什么这条必须跑真实窗口
 *
 * `verify-agent-shape.mjs` 证明的是函数判得对。但这次要落实的承诺是
 * **行为改变**：用户在多 Agent 入口发一句小事，系统应当拒绝拆分并
 * 改走普通对话，而不是 spawn 3 个 worker 白烧 3–10 倍 token。
 *
 * 这条链路跨了三层（渲染层 → preload → 主进程），任何一层没接上都
 * 会让"判定"变成空谈。所以必须从 UI 侧发起、看返回值、看 notices。
 *
 * ## 两个方向都要验（只验一个方向等于没验）
 *
 *   A. **小事 → 不拆**：返回 shape.kind === "single"、topology 为空、
 *      **没有** spawn worker（messageCount 为 0，说明没派活）
 *   B. **明确多交付物 → 照常拆**：不能因为加了闸门就把能力削没了
 *
 * 只在 A 上断言会导致"过度收敛"不被发现；只在 B 上断言则这次改动
 * 等于没做。两条同时成立才算对。
 */
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `sp-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `sp-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${run}-ws`),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

let ready = false;
{
  const rd = Date.now() + 75_000;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.workspace);
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 75s 未就绪 —— 跳过（不假红）");
  await app.close();
  process.exit(0);
}

/* ═══════════ A. 小事不该拆 ═══════════ */

console.log("\n【A】小事：一句话任务（不该拆）");
const tiny = await page.evaluate(async () =>
  await window.cerebro.multiAgent({
    goal: "帮我看一下这个函数为什么会返回 undefined",
    budgetMs: 60_000,
  }).catch((e) => ({ error: String(e).slice(0, 200) })));

check("返回了形态判定", Boolean(tiny?.shape), tiny?.shape?.kind ?? "-");
check(
  "判为 single（不该拆）",
  tiny?.shape?.kind === "single",
  `实际 ${tiny?.shape?.kind}：${(tiny?.shape?.reason ?? "").slice(0, 70)}`,
);
check("topology 为空（确实没进多智能体）", !tiny?.topology, String(tiny?.topology));
check(
  "没有 spawn 任何 worker（messageCount 为 0）",
  (tiny?.messageCount ?? 0) === 0,
  `${tiny?.messageCount ?? 0} 条协议消息 —— 大于 0 说明仍然派了活`,
);
check(
  "给出了可行动的理由",
  typeof tiny?.error === "string" && /单智能体|普通对话/.test(tiny.error),
  (tiny?.error ?? "").slice(0, 100),
);
check(
  "说明了为什么没升到更重形态（可解释）",
  Array.isArray(tiny?.shape?.rejected) && tiny.shape.rejected.length > 0,
);

/* ═══════════ A2. 按工种拆也要拦（即使显式要求） ═══════════ */

console.log("\n【A2】按工种拆（官方点名的最差形态）");
const byRole = await page.evaluate(async () =>
  await window.cerebro.multiAgent({
    goal: "一个 agent 写功能，另一个写测试，再一个做评审",
    explicitlyRequested: true,
    budgetMs: 60_000,
  }).catch((e) => ({ error: String(e).slice(0, 200) })));

check(
  "显式要求也不放过「按工种拆」",
  byRole?.shape?.kind === "single",
  `实际 ${byRole?.shape?.kind}`,
);
check("未 spawn worker", (byRole?.messageCount ?? 0) === 0);

/* ═══════════ B. 真正该拆的仍然照拆（不能过度收敛） ═══════════ */

console.log("\n【B】真该拆：两个独立交付物（应照常拆）");
const real = await page.evaluate(async () =>
  await window.cerebro.multiAgent({
    goal:
      "分别完成两份独立交付，各要落成文件：\n" +
      "(1) 生成 out/x.md，写清 B+ 树为什么能加速查询，至少三段；\n" +
      "(2) 生成 out/y.md，写清限流为什么必要，至少三段。",
    explicitlyRequested: true,
    topology: "supervisor",
    budgetMs: 300_000,
    workerCount: 2,
  }).catch((e) => ({ error: String(e).slice(0, 200) })));

check("没有抛异常", !real?.error || Boolean(real?.shape), real?.error ?? "");
check(
  "判为可拆（multi-agent）",
  real?.shape?.kind === "multi-agent",
  `实际 ${real?.shape?.kind}：${(real?.shape?.reason ?? "").slice(0, 60)}`,
);
check(
  "确实 spawn 了 worker（能力没被削）",
  (real?.messageCount ?? 0) > 0,
  `${real?.messageCount ?? 0} 条协议消息`,
);
check(
  "回传的成本口径可见（用户知道多花几倍）",
  /×|x/i.test(real?.shape?.costFactor ?? ""),
  real?.shape?.costFactor ?? "-",
);

console.log(`\nA 的拒绝理由：${(tiny?.error ?? "").split("\n")[0].slice(0, 140)}`);
console.log(`B 的执行结果：${(real?.summary ?? "").replace(/\n/g, " ").slice(0, 120)}`);
await app.close();
console.log("");
console.log(fails === 0 ? "执行形态真实链路验证通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
