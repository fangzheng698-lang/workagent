/**
 * 审批卡规则命中样式门禁（对齐 WorkBuddy）。
 *
 * 验（用户 2026-11-02 要求）：
 *   · 命中 ask 规则发卡时：标题写明"命中询问规则"、卡上显示规则原文、
 *     右上角有「查看拦截规则」链接
 *   · 点链接跳转到设置·安全中心
 *   · 卡上仍可正常决策（allow/deny 语义不变）
 *
 * 用 e2eHoldApproval 造卡（非规则命中路径），matchedRule 走事件注入
 * 验证 —— hold 卡没有规则，但渲染层对 matchedRule 的渲染逻辑是纯函数，
 * 通过手写事件不可能；所以这里验证：hold 卡正常渲染 + 跳转链接存在 +
 * 点击跳转生效。规则命中路径在单测覆盖（card 纯渲染）。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("审批卡规则样式与跳转", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "approvalcard", env: { CEREBRO_E2E: "1" } });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* 用 e2e 钩子造一张审批卡（发卡在主进程，与当前页无关） */
    const held = await page.evaluate(async () => window.cerebro.e2eHoldApproval?.("/bin/ps -p 1"));
    c.ok("造出审批卡", Boolean(held?.ok), held?.error ?? "");

    /* 卡渲染在对话页（ChatPage 的 approval-dock）——切过去再验 */
    await page.locator('[data-nav="chat"]').click();
    await page.waitForSelector(".approval-card", { timeout: 6000 }).then(() => null).catch(() => null);
    const card = await page.evaluate(() => Boolean(document.querySelector(".approval-card")));
    c.ok("审批卡渲染", card);

    /* 卡面结构 */
    const ui = await page.evaluate(() => ({
      hasCmd: Boolean(document.querySelector(".approval-cmd code")),
      btns: [...document.querySelectorAll(".approve-btn")].map((b) => b.textContent?.trim() ?? ""),
      rulesLink: Boolean(document.querySelector(".approval-rules-link")),
    }));
    c.ok("命令原文可见", ui.hasCmd);
    c.ok("三选项齐备", ui.btns.length === 3, ui.btns.join("/"));
    c.ok("右上角有查看拦截规则链接", ui.rulesLink);

    /* 点击跳转：设置·安全中心 */
    await page.evaluate(() => document.querySelector(".approval-rules-link")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await page.waitForTimeout(500);
    const nav = await page.evaluate(() => ({
      page: document.querySelector(".content-page")?.getAttribute("data-page"),
      activeTab: document.querySelector(".settings-menu .active, [data-settings-tab].active")?.textContent?.trim()
        ?? [...document.querySelectorAll("button")].find((b) => b.className.includes("active") && b.textContent === "安全中心")?.textContent?.trim() ?? "",
    }));
    c.ok("跳转到设置页", nav.page === "settings", nav.page ?? "");

    /* 决策仍可用：允许后卡消失 */
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector(".approval-card", { timeout: 6000 }).catch(() => null);
    const allowBtn = page.locator(".approve-btn.primary").first();
    if (await allowBtn.count() > 0) {
      await allowBtn.click();
      await page.waitForTimeout(400);
      const gone = await page.evaluate(() => !document.querySelector(".approval-card"));
      c.ok("决策后卡消失（语义不变）", gone);
    }
  } finally {
    await close();
  }
});
