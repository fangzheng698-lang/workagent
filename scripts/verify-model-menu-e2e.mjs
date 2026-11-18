process.env.CEREBRO_E2E_GATEWAY_BASE_URL ||= "http://127.0.0.1:9/v1";
process.env.CEREBRO_E2E_GATEWAY_API_KEY ||= "boot-key";
process.env.CEREBRO_E2E_GATEWAY_MODEL ||= "deepseek-flash";

import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("模型弹层遮挡修复验证", async (c) => {
  const { page, close, ready } = await launchApp({ tag: "menucheck" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    await page.locator(".model-btn").click();
    await page.locator(".model-menu").waitFor({ state: "visible", timeout: 5000 });
    const m1 = await page.locator(".model-menu").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, h: r.height, vh: innerHeight };
    });
    c.ok("打开时弹层整体在视口内", m1.top >= 8 && m1.bottom <= m1.vh, JSON.stringify(m1));

    /* 撑高内容：塞 8 个模型，模拟截图里的长列表场景 */
    await page.evaluate(async () => {
      for (let i = 0; i < 8; i++) {
        const s = await window.cerebro.settings();
        await window.cerebro.saveSettings({
          models: [...(s.models ?? []), {
            id: `m${i}`, name: `模型${i}`, baseUrl: `http://127.0.0.1:9/v${i}`,
            apiKey: "k", model: `model-${i}`, providerId: `p${i}`, api: "openai-completions",
          }],
        });
      }
    });
    await page.locator(".model-backdrop").click({ force: true });
    await page.locator(".model-btn").click();
    await page.locator(".model-menu").waitFor({ state: "visible", timeout: 5000 });
    const m2 = await page.locator(".model-menu").evaluate((el) => {
      const r = el.getBoundingClientRect();
      const sc = el.querySelector(".model-menu-scroll");
      return {
        top: r.top, bottom: r.bottom, h: r.height, vh: innerHeight,
        scrollable: sc ? sc.scrollHeight > sc.clientHeight : null,
      };
    });
    c.ok("内容撑高后弹层仍在视口内", m2.top >= 8 && m2.bottom <= m2.vh, JSON.stringify(m2));
    c.ok("内容超高时内部滚动生效", m2.scrollable === true, `scrollable=${m2.scrollable}`);
  } finally { await close(); }
});
