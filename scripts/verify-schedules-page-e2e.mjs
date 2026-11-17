/**
 * 定时任务页（WorkBuddy 同款布局）。
 *
 * 验：筛选标签、搜索、双列卡片、启停开关、马上执行、批量管理、运行记录。
 * 新建走真实 IPC，验证后清理。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("定时任务页对齐 WorkBuddy", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "schedpage" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    await page.locator('[data-nav="schedules"]').click();
    await page.waitForSelector('[data-page="schedules"]', { timeout: 8000 });
    c.ok("定时任务页打开", true);

    /* 通过真实 IPC 造两条任务 */
    const made = await page.evaluate(async () => {
      const snap = await window.cerebro.snapshot();
      const id = await window.cerebro.identity();
      const tenant = id?.tenantId || "tenant-east-gov";
      const conv = snap?.session?.id || id?.conversationId || "";
      const a = await window.cerebro.schedulesAdd({
        name: "每日巡检", prompt: "巡检任务：检查构建状态并汇报。不要调用工具。",
        tenantId: tenant, conversationId: conv, trigger: { kind: "daily", hour: 23, minute: 30 },
      });
      const b = await window.cerebro.schedulesAdd({
        name: "备份记忆", prompt: "备份记忆文件到临时目录。",
        tenantId: tenant, conversationId: conv, trigger: { kind: "interval", minutes: 720 },
      });
      return { a: a?.ok, b: b?.ok };
    });
    c.ok("真实 IPC 创建两条任务", made.a === true && made.b === true);

    /* 切走再切回，强制重新拉列表。设置已是独立窗口，用专家页做这次离开。 */
    await page.locator('[data-nav="experts"]').click();
    await page.locator('[data-nav="schedules"]').click();
    await page.waitForSelector('[data-page="schedules"]', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelectorAll(".sched-card").length >= 2, { timeout: 20000 }).catch(() => null);
    const grid = await page.evaluate(() => {
      const g = document.querySelector(".sched-grid");
      if (!g) return null;
      const cols = getComputedStyle(g).gridTemplateColumns.split(" ").length;
      return { cards: g.children.length, cols };
    });
    c.ok("卡片双列网格", Boolean(grid) && grid.cols === 2 && grid.cards >= 2, JSON.stringify(grid));

    /* 筛选标签 */
    const filters = await page.evaluate(() => [...document.querySelectorAll(".sched-filter")].map((b) => b.textContent.trim()));
    c.ok("筛选标签齐全", filters.some((t) => t.startsWith("全部")) && filters.some((t) => t.startsWith("已启用")) && filters.some((t) => t.startsWith("已暂停")), filters.join("/"));
    await page.locator(".sched-filter", { hasText: "已启用" }).click();
    const onCards = await page.evaluate(() => document.querySelectorAll(".sched-card").length);
    c.ok("筛选已启用只显示启用项", onCards === 2, `cards=${onCards}`);
    await page.locator(".sched-filter", { hasText: "全部" }).click();

    /* 开关：停用第一条（记住名字，排序会因启停变化，恢复时按名字找） */
    const pausedName = await page.evaluate(() => document.querySelector(".sched-card .sched-card-title")?.textContent ?? "");
    await page.locator(".sched-card .sched-switch").first().click();
    await page.waitForFunction(() => document.querySelectorAll(".sched-card.paused").length === 1, { timeout: 8000 }).catch(() => null);
    const paused = await page.evaluate(() => {
      const el = document.querySelector(".sched-card.paused .sched-when");
      return el?.textContent ?? "";
    });
    c.ok("停用后卡片显示已暂停", paused === "已暂停", paused);
    /* 恢复启用：点回同一张（停用卡沉底，按名字定位才准） */
    await page.evaluate((name) => {
      const card = [...document.querySelectorAll(".sched-card")]
        .find((el) => el.querySelector(".sched-card-title")?.textContent === name);
      card?.querySelector(".sched-switch")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }, pausedName);
    await page.waitForFunction(() => document.querySelectorAll(".sched-card.paused").length === 0, { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(600);

    /* 倒计时文案：启用状态的那张卡右下角应是「…后执行」（等 refresh 完成再取） */
    const dbg = await page.evaluate(() => ({
      cards: document.querySelectorAll(".sched-card").length,
      notPaused: document.querySelectorAll(".sched-card:not(.paused)").length,
      whens: [...document.querySelectorAll(".sched-card .sched-when")].map((e) => e.textContent),
    }));
    console.log("   ↪ debug:", JSON.stringify(dbg));
    const when = dbg.whens.find((w) => /后执行|即将执行/.test(w)) ?? dbg.whens[0] ?? "";
    c.ok("启用卡显示倒计时", /后执行|即将执行/.test(when), when);

    /* 搜索 */
    await page.locator('.sched-actions .icon-button[title="搜索"]').click();
    await page.locator(".sched-search").fill("备份");
    await page.waitForFunction(() => document.querySelectorAll(".sched-card").length === 1, { timeout: 6000 }).catch(() => null);
    const searched = await page.evaluate(() => document.querySelectorAll(".sched-card").length);
    c.ok("搜索过滤到 1 张卡", searched === 1, `cards=${searched}`);
    await page.locator(".sched-search").fill("");
    await page.evaluate(() => document.querySelector(".sched-search")?.blur());
    await page.waitForFunction(() => document.querySelectorAll(".sched-card").length === 2, { timeout: 6000 }).catch(() => null);

    /* 批量管理：勾选全部并删除 */
    await page.locator(".sched-secondary").click();
    await page.locator(".sched-batch-bar input[type=checkbox]").first().check();
    await page.locator(".sched-batch-bar button.danger").click();
    await page.waitForFunction(() => document.querySelectorAll(".sched-card").length === 0, { timeout: 8000 }).catch(() => null);
    const afterBatch = await page.evaluate(() => document.querySelectorAll(".sched-card").length);
    c.ok("批量删除清空列表", afterBatch === 0, `cards=${afterBatch}`);

    /* 运行记录视图 */
    await page.locator(".sched-tabs button", { hasText: "运行记录" }).click();
    const histOk = await page.waitForSelector(".sched-history, .sched-empty", { timeout: 6000 }).then(() => true).catch(() => false);
    c.ok("运行记录视图可打开", histOk);
  } finally {
    await close();
  }
});
