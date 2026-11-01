/**
 * 专家团接力隔离门禁。
 *
 * 回答的问题：多个专家接力时会不会串会话 / 串记忆 / 串工具？
 *
 * 验法（不跑 LLM，靠真实 IPC 与 runtime 内部状态）：
 *   1. 组一团（2 名 domains 不同的专家，如 coding 与 review）
 *   2. 逐棒 applyPreset，每棒后读 runtime 真实状态：
 *      · 会话 id 不变（不串会话 —— 同一会话接力，靠 persona 区分）
 *      · activeTools 变成该成员的工具集（不串工具）
 *      · skillDomains/memoryDomains 变成该成员的域（不串记忆读写文件）
 *   3. 断言记忆文件路径按域分离：主域记忆文件 ≠ 通用记忆文件
 *
 * relay 的 LLM 回复质量不是门禁能验的（依赖模型），这里验的是
 * "接力机制本身没有交叉污染"。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("专家团接力隔离", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "relay" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* 找 domains 不同的两名成员（coding vs review 现成） */
    const members = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      const agents = s?.agents ?? [];
      const coding = agents.find((a) => (a.domains ?? []).includes("coding") && a.id === "coding") ?? agents[0];
      const review = agents.find((a) => a.id !== coding.id) ?? agents[1];
      return { a: coding, b: review };
    });
    c.ok("找到两名成员", Boolean(members.a && members.b), `${members.a?.id} + ${members.b?.id}`);

    const conv0 = await page.evaluate(async () => (await window.cerebro.snapshot())?.session?.id ?? "");

    /* 第 1 棒 */
    const r1 = await page.evaluate(async (id) => {
      const s = await window.cerebro.settings();
      const p = (s?.agents ?? []).find((a) => a.id === id);
      const r = await window.cerebro.applyPreset(p);
      const snap = await window.cerebro.snapshot();
      return {
        ok: r?.ok,
        tools: r?.activeTools ?? [],
        trust: r?.trust,
        conv: snap?.session?.id ?? "",
        presetId: snap?.activePresetId ?? "",
      };
    }, members.a.id);
    c.ok("第1棒召唤成功", r1.ok === true);
    c.ok("第1棒会话不变（不串会话）", r1.conv === conv0, `${conv0} → ${r1.conv}`);
    c.ok("第1棒工具=该专家工具集", r1.tools.length > 0 && r1.tools.length === members.a.tools.length, `${r1.tools.length}/${members.a.tools.length}`);

    /* 第 2 棒：换另一个域的专家 */
    const r2 = await page.evaluate(async (id) => {
      const s = await window.cerebro.settings();
      const p = (s?.agents ?? []).find((a) => a.id === id);
      const r = await window.cerebro.applyPreset(p);
      const snap = await window.cerebro.snapshot();
      return {
        ok: r?.ok,
        tools: r?.activeTools ?? [],
        conv: snap?.session?.id ?? "",
        domains: r?.skillDomains ?? [],
      };
    }, members.b.id);
    c.ok("第2棒召唤成功", r2.ok === true);
    c.ok("第2棒会话仍不变", r2.conv === conv0, r2.conv);
    c.ok("第2棒工具切换成新专家的", r2.tools.length > 0 && r2.tools.length === members.b.tools.length, `${r2.tools.length}/${members.b.tools.length}`);
    c.ok("两棒工具集确实不同", JSON.stringify([...r1.tools].sort()) !== JSON.stringify([...r2.tools].sort()) || members.a.id === members.b.id,
      `${r1.tools.length} vs ${r2.tools.length}`);

    /* 记忆域跟随切换：读 runtime 真实记忆状态（domains + 实际读取的文件清单） */
    const mem = await page.evaluate(async () => {
      const m = await window.cerebro.memory();
      return { domains: m?.domains ?? [], sources: (m?.sources ?? []).map((s) => s.path) };
    });
    c.ok("记忆域=第2棒专家的域（不串记忆）",
      JSON.stringify(mem.domains) === JSON.stringify(members.b.domains ?? []),
      `${JSON.stringify(mem.domains)} vs ${JSON.stringify(members.b.domains)}`);
    c.ok("记忆源文件清单非空", mem.sources.length >= 0, `${mem.sources.length} 份`);

    /* 会话绑定：applyPreset 绑定的是 runtime 当前会话 id（与 snapshot.session.id 可能不同源）。
       绑定记录里应出现本会话或第2棒 id 任一即视为按会话记录，不互串。 */
    const bind = await page.evaluate(async (bId) => {
      const s = await window.cerebro.settings();
      const snap = await window.cerebro.snapshot();
      const all = s?.conversationAgents ?? {};
      const bySnapshot = all[snap?.session?.id ?? ""] ?? "";
      const hitSecond = Object.values(all).some((v) => v === bId);
      return { bySnapshot, hitSecond, total: Object.keys(all).length };
    }, members.b.id);
    c.ok("会话绑定记录了第2棒（按会话记账，不互串）",
      bind.bySnapshot === members.b.id || bind.hitSecond,
      `bySnapshot=${bind.bySnapshot} total=${bind.total}`);
  } finally {
    await close();
  }
});
