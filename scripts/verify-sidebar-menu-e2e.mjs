/**
 * 侧栏三点菜单 + 悬停卡片。
 *
 * 用户反馈的三件事都在这里：
 *   1. 点三点后菜单出现，界面不能白屏（之前菜单拆了 React 管的节点，一点就崩）。
 *   2. 悬停卡片显示一句普通摘要，不再是又粗又大的整段表格。
 *   3. 菜单关掉后这一行还能继续用（再点、切换会话都正常）。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("侧栏三点菜单不白屏", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "menu" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    const rowInfo = await page.evaluate(async () => {
      const list = await window.cerebro.conversations();
      const first = (list || [])[0];
      if (!first) return null;
      const row = document.querySelector(`.recent-item[data-conv="${first.id}"]`);
      return first && row ? { id: first.id, title: first.title || first.id } : null;
    });
    if (!rowInfo) { c.skip("侧栏会话行", "没有可用的会话"); return; }
    c.ok("侧栏有会话行", true, rowInfo.id);

    /* 悬停行 → 出现三点按钮 */
    await page.hover(`.recent-item[data-conv="${rowInfo.id}"]`);
    await page.waitForTimeout(200);
    const more = await page.locator(`.recent-item[data-conv="${rowInfo.id}"] .recent-more`).first();
    c.ok("悬停后出现三点按钮", await more.isVisible().catch(() => false));

    /* 点三点 → 菜单打开，root 里还有内容（没白屏） */
    await more.click();
    const menuOpen = await page.waitForSelector(".conv-more-menu", { timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("点三点后菜单打开", menuOpen);

    /* 菜单不能盖住主区，也不能掉出窗口底边。 */
    const geom = await page.evaluate(() => {
      const menu = document.querySelector(".conv-more-menu");
      const sidebar = document.querySelector(".sidebar");
      const btn = document.querySelector(".recent-more");
      if (!menu || !sidebar || !btn) return null;
      const m = menu.getBoundingClientRect();
      const s = sidebar.getBoundingClientRect();
      const b = btn.getBoundingClientRect();
      const deleteItem = [...menu.querySelectorAll("button")].find((el) => (el.textContent || "").includes("删除会话"));
      const d = deleteItem?.getBoundingClientRect();
      return {
        menuRight: m.right,
        sidebarRight: s.right,
        menuBottom: m.bottom,
        viewport: window.innerHeight,
        deleteTop: d?.top ?? -1,
        deleteBottom: d?.bottom ?? -1,
        buttonRight: b.right,
      };
    });
    c.ok("菜单不盖住右侧面板", Boolean(geom) && geom.menuRight <= geom.sidebarRight + 1, JSON.stringify(geom));
    c.ok("菜单底边留在窗口内", Boolean(geom) && geom.menuBottom <= geom.viewport - 4, JSON.stringify(geom));
    c.ok("删除会话仍在可视区内", Boolean(geom) && geom.deleteTop >= 0 && geom.deleteBottom <= geom.viewport - 4, JSON.stringify(geom));

    const alive = await page.evaluate(() => {
      const root = document.getElementById("root");
      return Boolean(root && root.children.length > 0 && document.querySelector(".sidebar"));
    });
    c.ok("菜单打开后界面没有白屏", alive);

    /* 悬停卡片被菜单盖住，不残留 */
    const cardGone = await page.evaluate(() => !document.querySelector(".conv-hover-card"));
    c.ok("菜单打开时悬停卡片已收起", cardGone);

    /* 靠下的会话：菜单必须向上翻，不能掉出窗口。 */
    await page.mouse.click(600, 400);
    await page.waitForSelector(".conv-more-menu", { state: "detached", timeout: 5000 }).catch(() => null);
    const low = await page.evaluate(() => {
      const scroller = document.querySelector(".recent-scroll");
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      const rows = [...document.querySelectorAll(".recent-item")].filter((row) => {
        const box = row.getBoundingClientRect();
        return box.height > 0 && box.bottom > 0;
      });
      const row = rows[rows.length - 1];
      return row?.getAttribute("data-conv") ?? null;
    });
    if (low) {
      await page.hover(`.recent-item[data-conv="${low}"]`);
      await page.waitForTimeout(200);
      await page.locator(`.recent-item[data-conv="${low}"] .recent-more`).first().click();
      await page.waitForSelector(".conv-more-menu", { timeout: 5000 });
      const lowGeom = await page.evaluate(() => {
        const menu = document.querySelector(".conv-more-menu");
        const sidebar = document.querySelector(".sidebar");
        if (!menu || !sidebar) return null;
        const m = menu.getBoundingClientRect();
        const s = sidebar.getBoundingClientRect();
        const deleteItem = [...menu.querySelectorAll("button")].find((el) => (el.textContent || "").includes("删除会话"));
        const d = deleteItem?.getBoundingClientRect();
        return {
          menuRight: m.right,
          sidebarRight: s.right,
          menuTop: m.top,
          menuBottom: m.bottom,
          viewport: window.innerHeight,
          deleteBottom: d?.bottom ?? -1,
        };
      });
      c.ok("靠下会话菜单不盖住右侧面板", Boolean(lowGeom) && lowGeom.menuRight <= lowGeom.sidebarRight + 1, JSON.stringify(lowGeom));
      c.ok("靠下会话菜单向上翻且留在窗口内", Boolean(lowGeom) && lowGeom.menuTop >= 4 && lowGeom.menuBottom <= lowGeom.viewport - 4, JSON.stringify(lowGeom));
      c.ok("靠下会话的删除项可点", Boolean(lowGeom) && lowGeom.deleteBottom > 0 && lowGeom.deleteBottom <= lowGeom.viewport - 4, JSON.stringify(lowGeom));
    } else {
      c.skip("靠下会话菜单", "没有会话行");
    }

    /* 点空白处关菜单 */
    await page.mouse.click(600, 400);
    const menuClosed = await page.waitForSelector(".conv-more-menu", { state: "detached", timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("点空白后菜单关闭", menuClosed);

    /* 关掉后行还能继续用：再点三点还能打开 */
    await page.hover(`.recent-item[data-conv="${rowInfo.id}"]`);
    await page.waitForTimeout(150);
    await page.locator(`.recent-item[data-conv="${rowInfo.id}"] .recent-more`).first().click();
    const reopen = await page.waitForSelector(".conv-more-menu", { timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("菜单可以再次打开", reopen);
    await page.mouse.click(600, 400);
    await page.waitForSelector(".conv-more-menu", { state: "detached", timeout: 5000 }).catch(() => null);

    /* 点击行本身仍能切换会话（行没有被菜单弄坏） */
    await page.locator(`.recent-item[data-conv="${rowInfo.id}"]`).click();
    const switched = await page.waitForFunction(async (id) => {
      const list = await window.cerebro.conversations();
      return (list || []).find((x) => x.active)?.id === id;
    }, rowInfo.id, { timeout: 10000 }).then(() => true).catch(() => false);
    c.ok("点行仍能切换会话", switched);

    /* 悬停卡片：普通字重、最多两行、单行摘要 */
    await page.hover(`.recent-item[data-conv="${rowInfo.id}"]`);
    const card = await page.waitForSelector(".conv-hover-card", { timeout: 4000 }).then(() => true).catch(() => false);
    c.ok("悬停出现会话卡片", card);
    if (card) {
      const style = await page.evaluate(() => {
        const el = document.querySelector(".conv-hover-title");
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { weight: cs.fontWeight, size: cs.fontSize, text: el.textContent || "" };
      });
      c.ok("卡片标题是正常字重", Boolean(style) && Number(style?.weight ?? 700) < 600, `weight=${style?.weight}`);
      c.ok("卡片标题字号正常", Number.parseFloat(style?.size ?? "15") <= 14, `size=${style?.size}`);
      c.ok("卡片标题是短摘要", (style?.text ?? "").length <= 60, `len=${(style?.text ?? "").length}`);
      /* 滚动摘要走得不快：动画周期至少 15 秒 */
      const dur = await page.evaluate(() => {
        const el = document.querySelector(".conv-preview-window span");
        return el ? getComputedStyle(el).animationDuration : "";
      });
      const secs = Number.parseFloat(dur || "0");
      c.ok("卡片摘要滚动够慢", secs >= 15, `duration=${dur}`);
    }
  } finally {
    await close();
  }
});
