/**
 * 功能页 → 点侧栏会话，必须回到聊天窗。
 *
 * 用户实测踩到：先点左侧「设置 / 专家·工具·技能 / 定时任务」进功能页，
 * 再点一条会话，底部弹出「已切换到会话 …」，但主区还是功能页 ——
 * runtime 确实切过去了，只有 `page` 没复位，于是聊天窗不出现。
 *
 * 判据不能只看 toast（toast 会骗人），要看**主区真的换成了对话页**：
 * 功能页根容器（[data-page]）消失、`.chat-page` 出现、导航高亮回对话。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

const PAGES = [
  { nav: "settings", name: "设置", root: '[data-page="settings"]' },
  { nav: "experts", name: "专家·工具·技能", root: '[data-page="experts"]' },
  { nav: "schedules", name: "定时任务", root: '[data-page="schedules"]' },
];

await runE2E("功能页点会话回到聊天窗", async (c) => {
  const { page, close, ready } = await launchApp({ tag: "conv-from-page" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    /*
     * 用**当前这条**会话就够了：根因是 page 没复位，跟切到哪一条无关。
     * 只挑"非当前会话"会让只有一条会话的干净环境直接跳过（假绿/空跑）。
     */
    const target = await page.evaluate(async () => {
      const list = await window.cerebro.conversations();
      const any = (list || [])[0];
      return any ? any.id : null;
    });
    if (!target) { c.skip("可点击的会话", "侧栏没有会话"); return; }

    for (const p of PAGES) {
      const navBtn = page.locator(`[data-nav="${p.nav}"]`).first();
      const hasNav = await navBtn.count();
      if (!hasNav) { c.skip(`进入${p.name}页`, "导航项不存在"); continue; }
      await navBtn.click();
      const onPage = await page.waitForSelector(p.root, { timeout: 8000 })
        .then(() => true).catch(() => false);
      c.ok(`能进入${p.name}页`, onPage, p.root);
      if (!onPage) continue;

      const row = page.locator(`.recent-item[data-conv="${target}"]`).first();
      const hasRow = await row.isVisible().catch(() => false);
      if (!hasRow) { c.skip(`从${p.name}点会话`, "会话行不可见"); continue; }
      await row.click();

      /* 切换成功：runtime 的 active 就是它 */
      const switched = await page.waitForFunction(async (id) => {
        const list = await window.cerebro.conversations();
        return (list || []).find((x) => x.active)?.id === id;
      }, target, { timeout: 15000 }).then(() => true).catch(() => false);
      c.ok(`从${p.name}点会话能切换成功`, switched);

      /* ★ 关键断言：主区必须离开功能页，进入对话页 */
      const leftPage = await page.waitForSelector(p.root, { state: "detached", timeout: 8000 })
        .then(() => true).catch(() => false);
      c.ok(`从${p.name}点会话后离开功能页`, leftPage);

      const chatShown = await page.waitForSelector(".chat-page", { timeout: 8000 })
        .then(() => true).catch(() => false);
      c.ok(`从${p.name}点会话后出现对话区`, chatShown);

      /* 左侧导航高亮也要回到「新建任务」，否则用户看不出自己在哪 */
      const navActive = await page.evaluate(() =>
        document.querySelector('[data-nav="chat"]')?.className?.includes("active") ?? false);
      c.ok(`从${p.name}返回后导航高亮在对话`, navActive);
    }
  } finally {
    await close();
  }
});
