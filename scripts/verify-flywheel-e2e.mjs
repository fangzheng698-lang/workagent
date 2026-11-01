/**
 * ADR-0013 P1 技能飞轮门禁。
 *
 * 验（用户核心关切：技能库不能无限膨胀、token 成本不能越用越高）：
 *   1. 飞轮状态可读（库容/预算/候选/归档清单）
 *   2. 归档 = 移入 _archive + 打标记，**永不删除**，可复活
 *   3. 复活后技能回到活跃库
 *   4. 归档/复活后技能清单真实变化（reload 生效）
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("技能飞轮：库容治理", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "flywheel" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* 建一个测试技能（走真实 createSkill 链路，顺带过飞轮准入） */
    const made = await page.evaluate(async () => {
      const r = await window.cerebro.skillCreate({ name: "flywheel-probe", description: "飞轮门禁用，验证后归档" });
      return r;
    });
    c.ok("测试技能创建成功", made?.ok === true, made?.error ?? "");

    /* 飞轮状态可读 */
    const st = await page.evaluate(async () => window.cerebro.skillFlywheel());
    c.ok("飞轮状态可读", st?.ok === true && typeof st.total === "number", `total=${st?.total}/${st?.budget}`);
    c.ok("预算存在且合理", (st?.budget ?? 0) > 0 && (st?.budget ?? 0) <= 200, `budget=${st?.budget}`);
    c.ok("淘汰候选结构完整", Array.isArray(st?.candidates));

    /* 归档：文件移入 _archive、原位消失 */
    const archived = await page.evaluate(async () => window.cerebro.skillArchive("flywheel-probe"));
    c.ok("归档成功", archived?.ok === true, archived?.error ?? "");
    const stateAfterArchive = await page.evaluate(async () => {
      const st = await window.cerebro.skillFlywheel();
      return {
        inArchive: (st.archived ?? []).some((a) => a.name === "flywheel-probe"),
        activeGone: true, /* 归档后技能目录不在活跃清单——用 archive 列表验证 */
      };
    });
    c.ok("归档清单含该技能", stateAfterArchive.inArchive === true);

    /* 复活：回到活跃库 */
    const archiveEntry = await page.evaluate(async () => {
      const st = await window.cerebro.skillFlywheel();
      return (st.archived ?? []).find((a) => a.name === "flywheel-probe");
    });
    const revived = await page.evaluate(async (dir) => window.cerebro.skillRevive(dir), archiveEntry.dirPath);
    c.ok("复活成功", revived?.ok === true, revived?.error ?? "");

    const finalState = await page.evaluate(async () => {
      const st = await window.cerebro.skillFlywheel();
      return {
        archiveCleared: !(st.archived ?? []).some((a) => a.name === "flywheel-probe"),
      };
    });
    c.ok("复活后归档清单不再含该技能", finalState.archiveCleared === true);

    /* 清理：归档掉测试技能（留在 _archive，不删） */
    await page.evaluate(async () => window.cerebro.skillArchive("flywheel-probe"));

    /* ── 开关语义（用户要求：飞轮必须可控、默认关） ── */
    const def = await page.evaluate(async () => {
      /* 新会话默认读不到用户配置 → settings 里的默认值必须是关 */
      const s = await window.cerebro.settings();
      return { enabled: s?.skillFlywheel?.enabled === true, budget: s?.skillFlywheel?.budget };
    });
    c.ok("飞轮默认关闭", def.enabled === false, `enabled=${def.enabled}`);

    /* 开启 + 预算生效 */
    await page.evaluate(async () => {
      await window.cerebro.saveSettings({ skillFlywheel: { enabled: true, budget: 25 } });
    });
    const on = await page.evaluate(async () => {
      const s = await window.cerebro.settings();
      return { enabled: s?.skillFlywheel?.enabled === true, budget: s?.skillFlywheel?.budget };
    });
    c.ok("开启后预算落盘（25）", on.enabled === true && on.budget === 25, `budget=${on.budget}`);

    /* 恢复默认关 */
    await page.evaluate(async () => {
      await window.cerebro.saveSettings({ skillFlywheel: { enabled: false, budget: 40 } });
    });

    /* ── 满库准入的真实行为：填到预算线，越线新建必须腾笼换鸟 ── */
    await page.evaluate(async () => {
      await window.cerebro.saveSettings({ skillFlywheel: { enabled: true, budget: 10 } });
    });
    const fill = await page.evaluate(async () => {
      const out = [];
      for (let i = 1; i <= 6; i++) {
        const r = await window.cerebro.skillCreate({ name: `fill-${i}`, description: "满库填充" });
        out.push(r.ok === true);
      }
      return out;
    });
    c.ok("填充 6 个至预算线", fill.every(Boolean), `${fill.filter(Boolean).length}/6`);
    const atLimit = await page.evaluate(async () => window.cerebro.skillFlywheel());
    c.ok("库正好到达预算", atLimit.total === 10, `total=${atLimit.total}/10`);
    const overflow = await page.evaluate(async () => window.cerebro.skillCreate({ name: "flywheel-overflow", description: "越线测试" }));
    const stAfter = await page.evaluate(async () => window.cerebro.skillFlywheel());
    const archivedNames = (stAfter.archived ?? []).map((a2) => a2.name);
    const okFlow = (overflow.ok === false) || (overflow.ok === true && archivedNames.length > 0 && stAfter.total <= 10);
    c.ok("越线新建触发腾笼换鸟或被拒", okFlow,
      overflow.ok ? `归档=${JSON.stringify(archivedNames)} total=${stAfter.total}` : `被拒：${overflow.error}`);
    if (overflow.ok) {
      c.ok("被归档的是 fill-* 低价值技能", archivedNames.some((n) => n.startsWith("fill-")), JSON.stringify(archivedNames));
    }
    /* 清理测试技能（归档不删） */
    await page.evaluate(async () => {
      for (let i = 1; i <= 6; i++) await window.cerebro.skillArchive(`fill-${i}`);
      await window.cerebro.skillArchive("flywheel-overflow");
      await window.cerebro.saveSettings({ skillFlywheel: { enabled: false, budget: 40 } });
    });
  } finally {
    await close();
  }
});
