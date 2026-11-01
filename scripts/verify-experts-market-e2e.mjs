/**
 * 专家市场（对齐 WorkBuddy）：卡片网格、分类筛选、排序、详情弹层、专家团。
 *
 * 专家 = settings.agents（真实预设）。详情弹层验证描述/标签/统计/示例问题。
 * 专家团 = 多成员接力：创建一团（2 名成员），验证卡片与成员标签；
 * 接力执行依赖模型，不在门禁里跑真实 LLM —— 只验到弹层打开为止。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("专家市场对齐 WorkBuddy", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "mkt" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* 顶行页签 + 排序 */
    const tabs = await page.evaluate(() => [...document.querySelectorAll(".mkt-tabs button")].map((b) => b.textContent.trim()));
    c.ok("专家/专家团页签", tabs.includes("专家") && tabs.includes("专家团"), tabs.join("/"));
    /* 顶行一行放齐：页签与右侧按钮同一高度（不许再叠两行） */
    const oneRow = await page.evaluate(() => {
      const tab = document.querySelector(".mkt-tabs");
      const btn = document.querySelector(".mkt-actions .secondary-button");
      if (!tab || !btn) return false;
      const a = tab.getBoundingClientRect();
      const b = btn.getBoundingClientRect();
      return Math.abs((a.top + a.height / 2) - (b.top + b.height / 2)) < 24;
    });
    c.ok("页签与按钮同一行", oneRow);
    const sorts = await page.evaluate(() => [...document.querySelectorAll(".mkt-sort-item")].map((b) => b.textContent.trim()));
    c.ok("排序三项", sorts.join("/") === "综合/最热/最新", sorts.join("/"));

    /* 卡片网格：双列、数量与预设数一致 */
    await page.waitForFunction(() => document.querySelectorAll(".mkt-card").length >= 1, { timeout: 8000 }).catch(() => null);
    const grid = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      const g = document.querySelector(".mkt-grid");
      return {
        presets: s?.agents?.length ?? 0,
        cards: g ? g.children.length : 0,
        cols: g ? getComputedStyle(g).gridTemplateColumns.split(" ").length : 0,
        first: document.querySelector(".mkt-card h3")?.textContent ?? "",
      };
    });
    c.ok("双列卡片与预设数一致", grid.cols === 2 && grid.cards === grid.presets, JSON.stringify(grid));
    c.ok("卡片有名称", grid.first.length > 0, grid.first);

    /* 分类筛选行 */
    const cats = await page.evaluate(() => [...document.querySelectorAll(".mkt-cat")].map((b) => b.textContent.trim()));
    c.ok("分类含全部", cats[0] === "全部", cats.join("/"));

    /* 点筛选：点一个真实存在的分类后卡片仍在 */
    await page.locator(".mkt-cat").nth(1).click();
    await page.waitForTimeout(300);
    const filtered = await page.evaluate(() => document.querySelectorAll(".mkt-card").length);
    c.ok("分类筛选可用", filtered >= 1, `cards=${filtered}`);
    await page.locator(".mkt-cat").first().click();

    /* 详情弹层 */
    await page.locator(".mkt-card").first().click();
    const detail = await page.waitForSelector(".mkt-detail", { timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("点卡片开详情弹层", detail);
    if (detail) {
      const d = await page.evaluate(() => ({
        title: document.querySelector(".mkt-detail-head h3")?.textContent?.trim() ?? "",
        desc: Boolean(document.querySelector(".mkt-detail-desc")),
        stats: document.querySelectorAll(".mkt-detail-stats > div").length,
        examples: document.querySelectorAll(".mkt-example").length,
        summon: Boolean(document.querySelector(".mkt-summon")),
      }));
      c.ok("详情有标题/描述/统计/示例/召唤", d.title.length > 0 && d.desc && d.stats === 3 && d.examples >= 1 && d.summon, JSON.stringify(d));
      await page.locator(".mkt-detail-close").click();
      await page.waitForSelector(".mkt-detail", { state: "detached", timeout: 4000 }).catch(() => null);
    }

    /* 专家团：切页签 → 组建一团（2 名成员）→ 卡片出现 */
    await page.locator(".mkt-tabs button").nth(1).click();
    await page.waitForTimeout(300);
    await page.locator(".mkt-actions .secondary-button").click();
    await page.waitForSelector(".mkt-team-form", { timeout: 5000 }).catch(() => null);
    /* 走真实 UI：填名 → 选前两个成员 → 创建（rt.saveSettings 会更新渲染层状态） */
    await page.locator(".mkt-team-form input").first().fill("门禁验证团");
    await page.locator(".mkt-team-form .tool-pick").nth(0).click();
    await page.locator(".mkt-team-form .tool-pick").nth(1).click();
    await page.locator(".mkt-team-form .primary-button").click();
    let created = { ok: false, why: "" };
    try {
      await page.waitForFunction(() => [...document.querySelectorAll(".mkt-card h3")].some((h) => h.textContent?.includes("门禁验证团")), { timeout: 6000 });
      created = { ok: true, why: "" };
    } catch {
      created = { ok: false, why: "card not shown" };
    }
    c.ok("专家团创建后立即出卡", created.ok === true, created.why);
    const teamCard = await page.evaluate(() => {
      const card = [...document.querySelectorAll(".mkt-card")].find((el) => el.querySelector("h3")?.textContent?.includes("门禁验证团"));
      if (!card) return null;
      return {
        chips: [...card.querySelectorAll(".mkt-card-tags span")].map((s) => s.textContent.trim()),
        run: Boolean(card.querySelector(".mkt-run")),
      };
    });
    c.ok("专家团卡片带成员顺序标签", Boolean(teamCard) && (teamCard?.chips.length ?? 0) === 2, JSON.stringify(teamCard));
    c.ok("专家团有接力按钮", Boolean(teamCard?.run));

    /* 任务弹层可打开（真实接力执行依赖模型，门禁不跑 LLM） */
    await page.locator(".mkt-run").first().click();
    const taskOpen = await page.waitForSelector(".mkt-detail textarea", { timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("交给专家团弹层可打开", taskOpen);
    await page.locator(".mkt-detail-close").click().catch(() => {});

    /* 清理：解散验证团 */
    await page.evaluate(() => window.cerebro.saveSettings({ expertTeams: [] }));
  } finally {
    await close();
  }
});
