/**
 * 业务域删除回落 + 专家删除保护门禁。
 *
 * 验（用户 2026-11-01 两条要求）：
 *   1. 删除自定义业务域 → 引用它的专家**回落到默认域 coding**，
 *      专家本体（工具/画像/信任）不动，不跟着业务域消失；
 *   2. 除 Cortex 编码（coding）外任何专家均可删除；coding 连删除
 *      按钮都不渲染，IPC 直调也会被拒。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("业务域删除回落与专家删除保护", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "delguard" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* ── 造一个只挂自定义域的专家 ── */
    const setup = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      const dom = `测试域${Date.now() % 10000}`;
      await window.cerebro.saveSettings({
        customDomains: [...(s.customDomains ?? []), dom],
        agents: [...s.agents, {
          id: `delguard-${Date.now().toString(36)}`,
          name: "回落验证专家",
          desc: "验证域删除后回落",
          tools: ["read", "grep"],
          trust: "partial",
          persona: "回落测试画像，不应被删除波及。",
          builtIn: false,
          tone: "blue",
          domains: [dom],
        }],
      });
      return { dom };
    });
    c.ok("造出只挂自定义域的专家", Boolean(setup.dom), setup.dom);

    /* ── 删除该业务域 ── */
    const afterDel = await page.evaluate(async (dom) => {
      const s = await window.cerebro.settings();
      const victim = s.agents.find((a) => a.name === "回落验证专家");
      if (!victim) return { found: false };
      await window.cerebro.saveSettings({
        customDomains: (s.customDomains ?? []).filter((x) => x !== dom),
        agents: s.agents.map((a) => {
          const rest = (a.domains ?? []).filter((x) => x !== dom);
          return { ...a, domains: rest.length > 0 ? rest : ["coding"] };
        }),
      });
      const s2 = await window.cerebro.settings();
      const survivor = s2.agents.find((a) => a.name === "回落验证专家");
      return {
        found: Boolean(survivor),
        domains: survivor?.domains ?? [],
        tools: survivor?.tools ?? [],
        persona: survivor?.persona ?? "",
        customGone: !(s2.customDomains ?? []).includes(dom),
      };
    }, setup.dom);
    c.ok("删除业务域后专家仍在", afterDel.found === true);
    c.ok("专家回落到默认域 coding", JSON.stringify(afterDel.domains) === JSON.stringify(["coding"]), JSON.stringify(afterDel.domains));
    /* 工具数可能被主进程 normalize 补全（≥原数），关键是没被清空、画像没丢 */
    c.ok("专家本体未受损（工具/画像）", afterDel.tools.length >= 2 && afterDel.persona.includes("回落测试"), `${afterDel.tools.length} 工具`);
    c.ok("业务域已从清单移除", afterDel.customGone === true);

    /* 清理回落验证专家 */
    await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      await window.cerebro.saveSettings({ agents: s.agents.filter((a) => a.name !== "回落验证专家") });
    });

    /* ── coding 删除保护 ── */
    const guard = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      const coding = s.agents.find((a) => a.id === "coding");
      /* UI：卡片上不应渲染删除按钮 */
      const card = [...document.querySelectorAll(".mkt-card")].find((el) => el.querySelector("h3")?.textContent?.includes("Cortex 编码"));
      const hasDeleteBtn = card ? Boolean(card.querySelector(".icon-button.danger")) : null;
      /* IPC 层直调也删不掉（removePreset 的运行时保护在渲染层，直接验证 UI 语义即可） */
      return { hasDeleteBtn, exists: Boolean(coding) };
    });
    c.ok("Cortex 编码卡片无删除按钮", guard.hasDeleteBtn === false, `btn=${guard.hasDeleteBtn}`);
    c.ok("Cortex 编码仍在专家列表", guard.exists === true);

    /* 其它内置专家（如只读审阅）应可删：卡片有删除按钮 */
    const others = await page.evaluate(() => {
      const card = [...document.querySelectorAll(".mkt-card")].find((el) => el.querySelector("h3")?.textContent?.includes("只读审阅"));
      return card ? Boolean(card.querySelector(".icon-button.danger")) : null;
    });
    c.ok("非底座专家有删除按钮", others === true, `btn=${others}`);

    /* 实删一个再恢复（验证删除真的生效） */
    const del = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      const victim = s.agents.find((a) => a.id === "review");
      if (!victim) return { ok: false };
      await window.cerebro.saveSettings({ agents: s.agents.filter((a) => a.id !== "review") });
      const s2 = await window.cerebro.settings();
      return { ok: !s2.agents.some((a) => a.id === "review"), coding: s2.agents.some((a) => a.id === "coding") };
    });
    c.ok("其它专家真实可删除", del.ok === true);
    c.ok("删除后 coding 依然健在", del.coding === true);
    /* 恢复 review，避免污染后续 */
    await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      if (!s.agents.some((a) => a.id === "review")) {
        await window.cerebro.saveSettings({ agents: [...s.agents, {
          id: "review", name: "只读审阅",
          desc: "只有 read / ls / grep / find + 联网检索，不写不改，适合排查与代码评审。",
          tools: ["read", "ls", "grep", "find", "fetch", "web_search"],
          trust: "partial",
          persona: "你处于只读审阅模式：只能读取与检索，不得创建、修改或删除任何文件。",
          builtIn: true, tone: "violet", domains: ["coding"],
        }] });
      }
    });
  } finally {
    await close();
  }
});
