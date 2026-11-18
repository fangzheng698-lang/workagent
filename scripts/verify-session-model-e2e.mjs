/**
 * 真窗口：每条会话用自己的模型，互不串号（2026-11-18）。
 *
 * 不用真实网关：只验证「实际 pin 进 runtime 的 provider / model」，
 * 用不可达地址照样能起 runtime（启动期的窗口探测有 catch）。
 *
 * 守的契约：
 *   1. A 钉模型 M1、B 钉 M2，两条会话并行且快照分别指向自己的 provider
 *   2. 全局 gateway 改成 M3 后，A/B 仍用原模型（不被全局热更带走）
 *   3. 未钉模型的会话 C 用全局 M3
 *   4. 切回 A/B 仍是各自模型（历史会话沿用原模型）
 *
 * 重型门禁，必须单独跑，不能和别的 Electron 门禁并行。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

/**
 * harness 的 ready 判据要求「真有 pinnedModel」，无网关会直接 ready=false。
 * 这里给一个不可达但格式合法的假网关：startup 只探测窗口（有 catch），
 * 不需要它回话；后面各会话再覆盖成各自的 provider。
 */
process.env.CEREBRO_E2E_GATEWAY_BASE_URL ||= "http://127.0.0.1:9/v1";
process.env.CEREBRO_E2E_GATEWAY_API_KEY ||= "boot-key";
process.env.CEREBRO_E2E_GATEWAY_MODEL ||= "deepseek-flash";

const mk = (tag) => ({
  id: `session-model-${tag}`,
  name: `会话模型 ${tag}`,
  baseUrl: "http://127.0.0.1:9/v1",
  apiKey: `key-${tag}`,
  model: `model-${tag}`,
  providerId: `sessprov-${tag}`,
  api: "openai-completions",
});

const M_A = mk("a");
const M_B = mk("b");
const G1 = { ...mk("global"), id: "session-model-global" };
const G2 = { ...mk("global2"), id: "session-model-global2" };

await runE2E("会话级模型隔离", async (c) => {
  const { page, close, ready } = await launchApp({ tag: "sessionmodel" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    const convA = `sm-a-${Date.now()}`;
    const convB = `sm-b-${Date.now()}`;
    const convC = `sm-c-${Date.now()}`;

    await page.evaluate(async ({ models, g1, convA, convB, m_a, m_b }) => {
      await window.cerebro.saveSettings({ models, gateway: g1 });
      const pin = { ...(await window.cerebro.settings()).conversationModels };
      const cfg = (m) => ({ baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId, api: m.api });
      pin[convA] = cfg(m_a);
      pin[convB] = cfg(m_b);
      await window.cerebro.saveSettings({ conversationModels: pin });
    }, { models: [M_A, M_B, G1, G2], g1: G1, convA, convB, m_a: M_A, m_b: M_B });

    const snap = async () => page.evaluate(async () => {
      const s = await window.cerebro.snapshot();
      return { provider: s?.model?.provider, model: s?.gateway?.model };
    });
    const start = async (conversationId) => {
      const r = await page.evaluate((id) => window.cerebro.start({ conversationId: id }), conversationId);
      if (r?.ok !== true) throw new Error(`start(${conversationId}) 失败：${r?.error || JSON.stringify(r)}`);
      return snap();
    };

    const a1 = await start(convA);
    c.ok("A 用自己钉的模型", a1.provider === M_A.providerId && a1.model === M_A.model, JSON.stringify(a1));
    const b1 = await start(convB);
    c.ok("B 用自己钉的模型（不是 A 的）", b1.provider === M_B.providerId && b1.model === M_B.model, JSON.stringify(b1));

    /* 全局换模型：钉住的 A/B 不能被带走 */
    await page.evaluate(async (g2) => {
      await window.cerebro.saveSettings({
        gateway: { baseUrl: g2.baseUrl, apiKey: g2.apiKey, model: g2.model, providerId: g2.providerId, api: g2.api },
      });
    }, G2);
    const c1 = await start(convC);
    c.ok("未钉模型的会话用新全局模型", c1.provider === G2.providerId && c1.model === G2.model, JSON.stringify(c1));
    const a2 = await start(convA);
    c.ok("★ 切全局后 A 仍是原模型", a2.provider === M_A.providerId && a2.model === M_A.model, JSON.stringify(a2));
    const b2 = await start(convB);
    c.ok("★ 切全局后 B 仍是原模型", b2.provider === M_B.providerId && b2.model === M_B.model, JSON.stringify(b2));

    /* 再切一轮：验证 parked runtime 接回也按指纹判定，不是碰运气 */
    const a3 = await start(convA);
    c.ok("切回 A 仍沿用原模型", a3.provider === M_A.providerId && a3.model === M_A.model, JSON.stringify(a3));

    /* UI 路径：选「仅此会话」后点模型，必须写进该会话的覆盖而不是全局 gateway */
    await page.locator(".model-btn").click();
    await page.locator(".model-scope button", { hasText: "仅此会话" }).click();
    const item = page.locator(".model-item", { hasText: M_B.name }).locator(".model-item-main");
    await item.click();
    const uiPinned = await page.waitForFunction(async ({ id, provider }) => {
      const s = await window.cerebro.settings();
      return s?.conversationModels?.[id]?.providerId === provider ? s.conversationModels[id] : null;
    }, { id: convA, provider: M_B.providerId }, { timeout: 15_000 }).then((h) => h.jsonValue()).catch(() => null);
    c.ok("UI「仅此会话」写入会话级覆盖", uiPinned?.model === M_B.model, JSON.stringify(uiPinned));
  } finally {
    await close();
  }
});
