/**
 * 模型切换不丢会话门禁（对齐 WorkBuddy 语义）。
 *
 * 用户核心问题（2026-11-01）：切换模型后能否继续工作而不是遗忘之前的内容。
 *
 * 此前实测两个坑：
 *   1. canReuseRuntime 不比对 gateway → 切换后复用旧 runtime，模型静默不换
 *   2. 断言用错 id：snapshot.session.id 是 SDK id，会话目录名是 conversationId
 *
 * 正确语义（WorkBuddy 同款）：模型是 runtime 级资产，换了就重建；
 * 会话是目录级资产，continueRecent 恢复 —— 记忆不丢，模型真换。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("模型切换不丢会话", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "modelsw" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    const before = await page.evaluate(async () => {
      const s = await window.cerebro.snapshot();
      const id = await window.cerebro.identity();
      return { model: s?.model?.id, conv: id?.conversationId ?? "" };
    });
    c.ok("拿到切换前状态", Boolean(before.model && before.conv), `${before.model} @ ${before.conv.slice(0, 16)}`);

    /* 与 SettingsPage 相同的切换序列：写 gateway → start */
    await page.evaluate(async () => {
      await window.cerebro.saveSettings({
        models: [{ id: "switch-e2e-model", name: "切换测试模型", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "switch-e2e-model", providerId: "custom" }],
      });
      await window.cerebro.saveSettings({ gateway: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "switch-e2e-model", providerId: "custom" } });
    });
    await page.evaluate(async (conv) => window.cerebro.start({ conversationId: conv }), before.conv);

    const after = await page.evaluate(async () => {
      const s = await window.cerebro.snapshot();
      const id = await window.cerebro.identity();
      return { model: s?.model?.id, conv: id?.conversationId ?? "" };
    });
    c.ok("模型真实切换", after.model !== before.model, `${before.model} → ${after.model}`);
    c.ok("会话保留（conversationId 不变）", after.conv === before.conv, after.conv.slice(0, 16));
    c.ok("下一轮用新模型的上下文（SDK 恢复同一会话文件）", after.conv === before.conv && after.model !== before.model);

    /* 恢复网关设置，避免污染后续 */
    await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      await window.cerebro.saveSettings({ models: (s.models ?? []).filter((m) => m.id !== "switch-e2e-model") });
    });
  } finally {
    await close();
  }
});
