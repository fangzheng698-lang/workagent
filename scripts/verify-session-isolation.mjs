/**
 * 两个会话缺陷的门禁（2026-11-14 用户反馈）。
 *
 * A. 召唤专家会话必须真新起一条干净会话，不能把当前历史带过去。
 * B. 切回一条还在执行的会话，第一帧就得是「正在处理」，
 *    不能先画「已完成」、等下一个事件再翻回来。
 *
 * 证据分两层：
 *  1. 源码接线（先剥注释，避免注释里的同名符号让断言恒真）——AGENTS.md §4/§7。
 *  2. 真 Electron 窗口：直接问主进程 pi:start 要权威忙态，并走一次
 *     真实的「点卡片 → 召唤」链路，看会话 id / 专家绑定 / 历史是否干净。
 *
 * 隔离：userData 在 /tmp，窗口是这次验证自己开的。重型门禁必须串行跑。
 */
import { readFileSync } from "node:fs";
import { launchApp } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

/* ══════════════ 1. 源码接线 ══════════════ */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const read = (p) => strip(readFileSync(p, "utf8"));
const main = read("electron/main.ts");
const bridge = read("src/bridge.ts");
const runtime = read("src/usePiRuntime.ts");
const appSrc = read("src/App.tsx");
const experts = read("src/pages/ExpertsPage.tsx");

check("pi:start 接回当前实例时回传权威忙态", /executing:\s*await current\.call<boolean>\("sessionBusy"\)/.test(main));
check("pi:start 接回停放实例时回传权威忙态", /executing:\s*await parkedHit\.call<boolean>\("sessionBusy"\)/.test(main));
check("pi:start 新建实例显式回传空闲", /executing:\s*false as const/.test(main));
check("桥接 start 类型声明了 executing", /executing\?:\s*boolean/.test(bridge));
check("start() 用主进程忙态恢复 streaming", /setStreaming\(Boolean\(r\.executing\)\)/.test(runtime));
check("切会话只在只读视图清 idle", /if \(viewedOnly\) setStreaming\(false\)/.test(runtime));
check(
  "切会话 / 建项目会话都按目标 id 回填历史",
  (runtime.match(/hydrateHistory\(\{\s*force: true, conversationId/g) ?? []).length >= 2,
);
check("详情召唤 / 示例问题 / 保存并召唤 三个入口都走新会话",
  /startExpertChat\(detail\)/.test(experts)
  && /startExpertChat\(detail, ex\)/.test(experts)
  && /startExpertChat\(draft\)/.test(experts));
/* 专家团接力仍需在**同一条**会话里换棒，applyPreset 本身不该被删。 */
check("专家页不再把示例问题发进当前会话", !/sendExample/.test(experts));
check("App 的召唤真切换会话再绑定专家", /rt\.switchConversation\(id\)/.test(appSrc)
  && /rt\.applyPreset\(preset\)/.test(appSrc));

/* ══════════════ 2. 真窗口 ══════════════ */
const app = await launchApp({
  tag: "session-isolation",
  env: { CEREBRO_E2E: "1" },
  readyTimeoutMs: 90_000,
});
const page = app.page;

/** 干净环境会停在「连接模型」；走产品自己的「稍后配置」进主界面。 */
if (!app.ready) {
  const skip = page.getByRole("button", { name: "稍后配置，先用本地能力" });
  /* 窗口刚起来时按钮可能还没渲染，直接 evaluate 会撞上 about:blank 的 SecurityError。 */
  await skip.waitFor({ timeout: 15_000 }).catch(() => null);
  if (await skip.count()) await skip.click();
  else {
    await page.waitForLoadState("domcontentloaded").catch(() => null);
    await page.evaluate(() => {
      try { sessionStorage.setItem("cortex:setup-skipped", "1"); } catch { /* 文档尚未就绪 */ }
    }).catch(() => null);
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  const up = await page.waitForFunction(async () => {
    const s = await window.cerebro?.snapshot?.().catch(() => null);
    return Boolean(s?.workspace);
  }, null, { timeout: 60_000 }).then(() => true).catch(() => false);
  check("跳过模型配置后运行时起来了", up);
  if (!up) {
    await app.close();
    process.exit(1);
  }
}

try {
  /* 干净环境 settings 里可能还没落 conversationId，主进程快照才是权威。 */
  const convA = await page.evaluate(async () => (await window.cerebro.snapshot())?.conversationId || "");
  check("拿到起始会话", Boolean(convA), convA);

  /*
   * B 的核心证据：把 runtime 标成真在跑（不启模型、不跑 bash），
   * 再走一次和切会话相同的 pi:start。主进程必须把忙态带回来。
   * 空闲态做一次对照，防止断言被「恒 true」骗过。
   */
  const held = await page.evaluate(() => window.cerebro.e2eHoldExecution(true));
  check("造出执行中状态", held?.ok === true, held?.error || "");
  const busy = await page.evaluate((id) => window.cerebro.start({ conversationId: id }), convA);
  check("接回执行中会话时 pi:start 回传 executing=true", busy?.executing === true,
    JSON.stringify(busy));

  await page.evaluate(() => window.cerebro.e2eHoldExecution(false));
  const idle = await page.evaluate((id) => window.cerebro.start({ conversationId: id }), convA);
  check("空闲会话 pi:start 回传 executing=false（对照组）", idle?.executing === false,
    JSON.stringify(idle));

  /*
   * 渲染层的硬证据：点侧栏「再回到这条会话」，走完整 UI 链路。
   * streaming 恢复成 true 时 composer 渲染中止按钮；误标成已完成时
   * 渲染的是发送按钮。忙碌 / 空闲各做一次，构成因果对照。
   */
  const rowA = page.locator(`.recent-item[data-conv="${convA}"]`).first();
  const hasRow = await rowA.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  check("侧栏能点到起始会话", hasRow, convA);
  if (hasRow) {
    await page.evaluate(() => window.cerebro.e2eHoldExecution(true));
    await rowA.click();
    /* 等 React 收尾，不用固定延时：切会话要重扫技能、回填历史。 */
    const liveSeen = await page.waitForFunction(
      () => document.querySelectorAll('[aria-label="中止"]').length >= 1,
      null, { timeout: 15_000 },
    ).then(() => true).catch(() => false);
    const live = await page.evaluate(() => ({
      abort: document.querySelectorAll('[aria-label="中止"]').length,
      send: document.querySelectorAll('[aria-label="发送"]').length,
      labels: [...document.querySelectorAll(".tp-label")].map((e) => (e.innerText || "").trim()),
    }));
    check("切回执行中会话，界面第一帧就是执行态（中止按钮在场）",
      liveSeen && live.abort >= 1 && live.send === 0, JSON.stringify(live));
    check("轮次标题没有误标「已完成」", !live.labels.includes("已完成"), live.labels.join(",") || "无轮次");

    await page.evaluate(() => window.cerebro.e2eHoldExecution(false));
    await rowA.click();
    const idleSeen = await page.waitForFunction(
      () => document.querySelectorAll('[aria-label="发送"]').length >= 1,
      null, { timeout: 15_000 },
    ).then(() => true).catch(() => false);
    const backIdle = await page.evaluate(() => ({
      abort: document.querySelectorAll('[aria-label="中止"]').length,
      send: document.querySelectorAll('[aria-label="发送"]').length,
    }));
    check("空闲时切回仍是发送按钮（对照组）", idleSeen && backIdle.send >= 1 && backIdle.abort === 0,
      JSON.stringify(backIdle));
  }

  /* A 的真实链路：专家页 → 卡片详情 → 召唤到新会话。全程点 UI，不调内部方法。 */
  await page.locator("[data-nav='experts']").click();
  await page.waitForSelector("[data-page='experts']", { timeout: 8_000 });
  const card = page.locator(".mkt-card").first();
  check("专家页有可选卡片", (await card.count()) > 0);
  await card.click();
  await page.waitForSelector(".mkt-summon", { timeout: 5_000 });
  check("召唤按钮标明是开新会话", (await page.locator(".mkt-summon").innerText()).includes("新会话"));
  await page.locator(".mkt-summon").click();
  /*
   * 召唤内部是 async：先 switchConversation（可能重建 runtime），再
   * applyPreset 落盘绑定，最后才切回欢迎页。逐项等真实状态，别抢跑。
   */
  const convChanged = await page.waitForFunction(async (oldId) => {
    const snap = await window.cerebro.snapshot().catch(() => null);
    return Boolean(snap?.conversationId && snap.conversationId !== oldId);
  }, convA, { timeout: 25_000 }).then(() => true).catch(() => false);
  check("召唤后立刻换到另一条会话", convChanged, convA);

  const boundSeen = await page.waitForFunction(async () => {
    const s = await window.cerebro.settings().catch(() => null);
    const snap = await window.cerebro.snapshot().catch(() => null);
    return Boolean(s?.conversationAgents?.[snap?.conversationId || ""]);
  }, null, { timeout: 15_000 }).then(() => true).catch(() => false);
  check("新会话绑定了召唤的专家", boundSeen);
  await page.waitForSelector(".composer-input", { timeout: 12_000 }).catch(() => null);
  /*
   * switchConversation / applyPreset / 切回欢迎页是三段异步落盘，任何
   * 一段晚一点都会让下面的快照读到「旧 settings + 新会话 id」的错配值。
   * 先等三件事同时成立，再读快照，避免偶发假红（实测曾出现
   * bound=undefined、欢迎页 placeholder 为空）。
   */
  const settled = await page.waitForFunction(async (oldId) => {
    const s = await window.cerebro.settings().catch(() => null);
    const snap = await window.cerebro.snapshot().catch(() => null);
    const box = document.querySelector(".composer-input");
    const placeholder = box instanceof HTMLTextAreaElement ? box.placeholder : "";
    const conv = snap?.conversationId || s?.conversationId || "";
    return Boolean(conv && conv !== oldId
      && s?.activeAgentId
      && s?.conversationAgents?.[conv] === s.activeAgentId
      && placeholder.includes("告诉我你想做什么"));
  }, convA, { timeout: 20_000 }).then(() => true).catch(() => false);
  check("召唤后稳定落到「已绑定专家 + 空白欢迎页」的新会话", settled);

  const after = await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    const snap = await window.cerebro.snapshot();
    const box = document.querySelector(".composer-input");
    return {
      conv: snap?.conversationId || s?.conversationId || "",
      agents: s?.conversationAgents ?? {},
      active: s?.activeAgentId || "",
      placeholder: box instanceof HTMLTextAreaElement ? box.placeholder : "",
    };
  });
  check("召唤后真的换了一条新会话", Boolean(after.conv) && after.conv !== convA, `${convA} -> ${after.conv}`);
  check("新会话绑定了召唤的专家", Boolean(after.active)
    && after.agents[after.conv] === after.active, `active=${after.active} bound=${after.agents[after.conv]}`);
  check("主区停在空白欢迎页", after.placeholder.includes("告诉我你想做什么"), after.placeholder);

  const hist = await page.evaluate((id) => window.cerebro.history({ conversationId: id }), after.conv);
  check("新会话历史是空的，没有串进旧会话内容", Array.isArray(hist) && hist.length === 0,
    `len=${Array.isArray(hist) ? hist.length : "?"}`);

} catch (err) {
  console.log(`❌ 验证中断：${err?.message ?? err}`);
  fails += 1;
} finally {
  await app.close();
}

console.log(fails === 0 ? "verify-session-isolation: ok" : `verify-session-isolation: ${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
