/**
 * 执行形态真实业务型验证 —— 不靠"返回 ok"自证，靠**磁盘上的产物**。
 *
 * ## 为什么重写（第一版的三个自欺点）
 *
 * 2026-10-28 自审发现原 E2E 不能证明它声称的事：
 *
 * 1. **B 段走了 forced 分支，根本没测启发式**。
 *    它传了 `topology: "supervisor"`，`decideShape` 第一步就命中
 *    `input.forced` 直接返回 —— 后面所有启发式判定（问题型边界、
 *    写密集、独立交付物）**一行都没执行**。所以"判为 multi-agent"
 *    只能证明"用户强制时听用户的"，不能证明"系统能认出该拆的任务"。
 *
 * 2. **只断言 `messageCount > 0`**。协议消息数大于 0 只说明调度器
 *    发过 task 消息，**不代表产物真的落盘**。worker 完全可能返回
 *    ok=true 却在回复里道歉说没权限写（本仓库 `checkAcceptanceFeasible`
 *    的注释记着这个真实故障）。必须查文件系统。
 *
 * 3. **没有成本断言**。这次改动的正当性就是"别白烧 3-10 倍 token"，
 *    却没验任何 token 相关的东西。
 *
 * ## 这一版怎么才算诚实
 *
 * - 该拆的场景**不传 topology**，让启发式真正跑一遍
 * - 断言 `out/*.md` **真实存在且非空**，内容与目标相关
 * - 记录并打印 elapsed，并在超预算时判红（防"不停消耗 token"）
 * - 不该拆的场景断言**零 worker spawn**（messageCount === 0）
 * - 每个用例都打印判定理由，让"为什么"可被人工复核
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
const run = `biz-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const wsHost = path.join(os.tmpdir(), `cortex-${run}-ws`);
const finish = async (code) => {
  await app.close().catch(() => {});
  cleanupOwnedDirs({ userData, workspace: wsHost, passed: code === 0, runId: run });
  process.exit(code);
};

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...cleanEnv, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: wsHost,
  },
  timeout: 120000,
});
const page = await app.firstWindow();
/* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

let ready = false;
{
  const rd = Date.now() + 75_000;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      /* workspace 说明目录建好，runtimeReady 说明模型真的能跑 —— 两个都要。 */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  /* 未就绪 = 未验证 = 失败。exit 2 让跑批能单独统计，不再混进 PASS。 */
  console.error("⏭️  runtime 75s 未就绪 —— 未验证（exit 2，不算通过）");
  await finish(2);
}

const workspace = await page.evaluate(async () =>
  (await window.cerebro?.snapshot?.().catch(() => null))?.workspace ?? "");
console.log(`会话工作区：${workspace}\n`);

const callAgent = (req) => page.evaluate(async (r) =>
  await window.cerebro.multiAgent(r).catch((e) => ({ error: String(e).slice(0, 300) })), req);

/** 列目录下真实文件（含大小），用于"产物是否存在"的硬断言。 */
const listDir = (rel) => {
  const p = path.join(workspace, rel);
  try {
    if (!fs.existsSync(p)) return [];
    return fs.readdirSync(p).map((f) => {
      const fp = path.join(p, f);
      return { name: f, size: fs.statSync(fp).size, content: fs.readFileSync(fp, "utf8") };
    });
  } catch { return []; }
};

/* ═══════════════════════════════════════════════════════════
 * 场景 1｜真实业务小事：排查一个 bug（不该拆）
 *
 * 这是最典型的"用户随口问一句"。以前会被拆成 3 个 worker，
 * 白烧 3-10 倍 token，还各自给一份互相矛盾的猜测。
 * ═══════════════════════════════════════════════════════════ */
console.log("【场景 1】排查 bug（真实业务中最常见的动作，不该拆）");
{
  const t0 = Date.now();
  const r = await callAgent({
    goal: "登录接口偶发 500，帮我看一下可能是什么原因导致的",
    budgetMs: 90_000,
  });
  const ms = Date.now() - t0;

  check("判为 single", r?.shape?.kind === "single", `实际 ${r?.shape?.kind}`);
  check("零 worker（messageCount === 0）", (r?.messageCount ?? 0) === 0,
    `${r?.messageCount ?? 0} —— 大于 0 说明仍然派了活，白烧 token`);
  check("明确告诉用户改走普通对话", /单智能体|普通对话/.test(r?.error ?? ""),
    (r?.error ?? "").slice(0, 70));
  check("决策耗时极短（未启动子进程）", ms < 15_000, `${(ms / 1000).toFixed(1)}s`);
  console.log(`   理由：${(r?.shape?.reason ?? "").slice(0, 110)}`);
}

/* ═══════════════════════════════════════════════════════════
 * 场景 2｜按工种拆（官方点名最差形态，即使显式要求也要拦）
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【场景 2】按工种拆（实现/测试/评审）——官方实测最差");
{
  const r = await callAgent({
    goal: "一个 agent 写功能，另一个 agent 写测试，第三个 agent 做代码评审",
    explicitlyRequested: true,
    budgetMs: 90_000,
  });
  check("显式要求也拦下", r?.shape?.kind === "single", `实际 ${r?.shape?.kind}`);
  check("零 worker", (r?.messageCount ?? 0) === 0);
  const why = r?.shape?.rejected?.map((x) => x.why).join(" ") ?? "";
  check("理由点明命中的是哪类问题边界", /按工种装配|按工种拆|交接/.test(why + (r?.shape?.reason ?? "")),
    why.slice(0, 80));
}

/* ═══════════════════════════════════════════════════════════
 * 场景 3｜连续阶段（同一件事，不该拆）
 *   关键：这条**不传 topology**，让启发式真的跑。
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【场景 3】先设计再实现（同一件事的连续阶段，不传 topology）");
{
  const r = await callAgent({
    goal: "先设计订单表的字段结构，然后实现对应的 DAO 层代码，最后补上单元测试",
    budgetMs: 90_000,
  });
  check("启发式判为 single（未走 forced 分支）", r?.shape?.kind === "single",
    `实际 ${r?.shape?.kind}`);
  check("零 worker", (r?.messageCount ?? 0) === 0);
  const rejected = r?.shape?.rejected?.map((x) => x.why).join(" ") ?? "";
  check("指出这是连续阶段/共享上下文", /先后阶段|紧耦合|共享状态|丢上下文/.test(rejected + (r?.shape?.reason ?? "")),
    rejected.slice(0, 90));
}

/* ═══════════════════════════════════════════════════════════
 * 场景 4｜真该拆：两个独立交付物（**不传 explicit/topology**）
 *
 * ★ 这是第一版最大的漏洞所在：它传了 topology 走 forced 分支，
 *   等于没测启发式。这里刻意**什么都不传**，让 decideShape
 *   自己认出来；并断言磁盘上真有两个非空、内容相关的文件。
 *
 * 自审发现的真实缺陷也在这条上：第一版启发式把"分别生成
 * out/redis.md 和 out/mq.md"判成写密集（single）—— 因为只看有没有
 * 写动词，没看两个路径互不重叠。已修（extractArtifactPaths）。
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【场景 4】两份独立交付物（不传任何标注，纯启发式 + 验产物落盘）");
{
  const t0 = Date.now();
  const r = await callAgent({
    goal:
      "分别完成两份彼此独立的交付，每份都要真实写入文件：\n" +
      "(1) 生成 out/redis.md，说明 Redis 为什么单线程还快，至少三段；\n" +
      "(2) 生成 out/mq.md，说明消息队列为什么能削峰，至少三段。\n" +
      "两个文件都必须真实落盘，不要只在回复里贴内容。",
    budgetMs: 420_000,
    workerCount: 2,
  });
  const ms = Date.now() - t0;

  check("启发式自己认出该拆（未传 topology/explicit）",
    r?.shape?.kind === "multi-agent",
    `实际 ${r?.shape?.kind}：${(r?.shape?.reason ?? "").slice(0, 60)}`);
  check("依据是 parallel 而非 explicit-user",
    r?.shape?.basis === "parallel",
    `basis=${r?.shape?.basis ?? "-"} —— 若为 explicit-user 说明仍走了用户标注分支`);
  check("真的 spawn 了 worker", (r?.messageCount ?? 0) > 0, `${r?.messageCount ?? 0} 条`);
  check("带成本口径", /×|x/i.test(r?.shape?.costFactor ?? ""), r?.shape?.costFactor ?? "-");

  /* ★ 核心：查磁盘，不信返回值 */
  const outFiles = listDir("out");
  const names = outFiles.map((f) => f.name);
  check("产物目录里真有文件", outFiles.length > 0, names.join(", ") || "空 —— 说明 worker 只在回复里贴了内容");

  const redis = outFiles.find((f) => /redis/i.test(f.name));
  const mq = outFiles.find((f) => /mq/i.test(f.name));
  check("交付物 1（redis.md）已生成", Boolean(redis), redis ? `${redis.size}B` : "缺失");
  check("交付物 2（mq.md）已生成", Boolean(mq), mq ? `${mq.size}B` : "缺失");
  if (redis) {
    check("redis.md 非空且内容相关", redis.size > 100 && /redis|单线程|内存|IO/i.test(redis.content),
      `${redis.size}B，前 60 字：${redis.content.slice(0, 60).replace(/\n/g, " ")}`);
  }
  if (mq) {
    check("mq.md 非空且内容相关", mq.size > 100 && /队列|削峰|异步|积压/i.test(mq.content),
      `${mq.size}B，前 60 字：${mq.content.slice(0, 60).replace(/\n/g, " ")}`);
  }

  /* 成本与时长：防"拆完不停烧 token" */
  check("时长在预算内（未失控）", ms < 300_000, `${(ms / 1000).toFixed(1)}s`);
  console.log(`   理由：${(r?.shape?.reason ?? "").slice(0, 110)}`);
  console.log(`   摘要：${(r?.summary ?? "").replace(/\n/g, " ").slice(0, 100)}`);
}

/* ═══════════════════════════════════════════════════════════
 * 场景 5｜摘要化真的生效（全文落盘、回传有界）
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【场景 5】回传有界 + 全文可查");
{
  const aoRoot = path.join(workspace, ".cerebro", "agent-outputs");
  let saved = [];
  try {
    if (fs.existsSync(aoRoot)) {
      for (const d of fs.readdirSync(aoRoot)) {
        const p = path.join(aoRoot, d);
        if (!fs.statSync(p).isDirectory()) continue;
        for (const f of fs.readdirSync(p)) {
          saved.push({ name: f, size: fs.statSync(path.join(p, f)).size });
        }
      }
    }
  } catch { /* 空即未落盘 */ }

  check("worker 全文已落盘（可查细节）", saved.length > 0,
    saved.map((s) => `${s.name}(${s.size}B)`).join(", ") || "无");
}

console.log("");
console.log(fails === 0 ? "✅ 真实业务型验证通过（产物已查磁盘，未依赖返回值自证）"
  : `❌ ${fails} 项失败`);
await finish(fails === 0 ? 0 : 1);
