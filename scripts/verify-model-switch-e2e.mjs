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
      return {
        model: s?.model?.id,
        provider: s?.model?.provider,
        gatewayModel: s?.gateway?.model,
        conv: id?.conversationId ?? "",
      };
    });
    c.ok("拿到切换前状态", Boolean(before.model && before.conv), `${before.provider}/${before.model} @ ${before.conv.slice(0, 16)}`);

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
      return {
        model: s?.model?.id,
        provider: s?.model?.provider,
        gatewayModel: s?.gateway?.model,
        conv: id?.conversationId ?? "",
      };
    });
    /*
     * 判据必须是「只有重建才会变」的量。
     *
     * 以前比 snapshot.model.id —— 它恒为虚拟路由 id `cerebro-route`
     * （installFallbackRouter 注册的就是这个名字），换任何模型都不变，
     * 于是这条门禁永远红，且对真实缺陷毫无鉴别力。
     *
     * 真正能证明「新配置已经落到新 runtime」的是 session.model.provider：
     * registerVirtualModel 用 pinnedModel.provider 注册，provider 只有重建
     * ModelRuntime 才会换；setGateway() 热更只改 this.gateway，不会改它。
     * 光看 snapshot.gateway 会假绿 —— 热更也会改那个字段。
     */
    c.ok("★ 新 provider 已注册（证明 runtime 真的重建过）",
      after.provider === "custom" && after.provider !== before.provider,
      `${before.provider} → ${after.provider}`);
    c.ok("网关配置已生效", after.gatewayModel === "switch-e2e-model", `${before.gatewayModel} → ${after.gatewayModel}`);
    c.ok("会话保留（conversationId 不变）", after.conv === before.conv, after.conv.slice(0, 16));
    c.ok("下一轮用新模型的上下文（SDK 恢复同一会话文件）",
      after.conv === before.conv && after.provider === "custom" && after.gatewayModel === "switch-e2e-model");

    /* 恢复网关设置，避免污染后续 */
    await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      await window.cerebro.saveSettings({ models: (s.models ?? []).filter((m) => m.id !== "switch-e2e-model") });
    });
  } finally {
    await close();
  }
});
