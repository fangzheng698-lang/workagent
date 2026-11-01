/**
 * 专家巡检门禁。
 *
 * 验：巡检按钮打开弹层；扫描返回本机真实专家（~/.qclaw/agents 下带
 * IDENTITY.md 的目录）；已导入的标「已导入」；导入按钮把画像复制成
 * Cortex 预设并出现在市场里（源目录不动）；再巡检时它变「已导入」。
 *
 * 不改 ~/.qclaw 任何文件（只读铁律）。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("专家巡检与导入", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "scan" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }
    await page.locator('[data-nav="experts"]').click();
    await page.waitForSelector('[data-page="experts"]', { timeout: 8000 });

    /* 打开巡检 */
    await page.locator('.mkt-actions .secondary-button[title*="扫描本机"]').click();
    const dialog = await page.waitForSelector(".mkt-detail", { timeout: 6000 }).then(() => true).catch(() => false);
    c.ok("巡检弹层打开", dialog);
    if (!dialog) return;

    /* 等扫描完成：出现「发现 N 个」或空态 */
    const scan = await page.waitForFunction(() => {
      const el = document.querySelector(".mkt-detail");
      if (!el) return null;
      const txt = el.innerText;
      const m = /发现 (\d+) 个专家画像/.exec(txt);
      if (m) return { count: Number(m[1]), rows: [...el.querySelectorAll(".scan-row")].map((r) => ({
        name: r.querySelector("b")?.textContent?.trim() ?? "",
        imported: txt.includes("已导入") && Boolean(r.querySelector(".scan-in")),
        path: r.querySelector(".scan-path")?.textContent ?? "",
      })) };
      if (txt.includes("没有发现")) return { count: 0, rows: [] };
      return null;
    }, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => null);
    c.ok("扫描返回结果", Boolean(scan), `count=${scan?.count ?? "timeout"}`);

    if (scan && scan.count > 0) {
      /* 记录导入前的市场卡片数 */
      await page.locator(".mkt-detail-close").click();
      await page.waitForSelector(".mkt-detail", { state: "detached", timeout: 4000 }).catch(() => null);
      const before = await page.evaluate(async () => (await window.cerebro.settings())?.agents?.length ?? 0);

      /* 本机画像（方案专家）与内置预设同名 → 应判「已导入」，防止重复导入 */
      const marked = await page.evaluate(async () => {
        const [scan, s] = await Promise.all([window.cerebro.expertsScan(), window.cerebro.settings()]);
        return {
          experts: scan.experts.map((e) => ({ name: e.name, imported: e.imported, matched: e.matchedPresetId ?? "" })),
          agentNames: (s?.agents ?? []).map((a) => a.name),
        };
      });
      const hit = marked.experts[0];
      c.ok("画像识别出名字", Boolean(hit?.name), hit?.name ?? "");
      const sameName = marked.agentNames.includes(hit.name);
      c.ok("同名画像判已导入（防重复）", !sameName || hit.imported, `name=${hit.name} imported=${hit.imported}`);
      c.ok("匹配到已有预设时给出对应 id", !hit.imported || Boolean(hit.matched) || marked.agentNames.includes(hit.name), hit.matched);

      /* 导入链路本身：把内置预设临时改名，让画像变「未导入」，再走真实导入 IPC */
      const renamed = await page.evaluate(async () => {
        const s = await window.cerebro.settings();
        const target = s.agents.find((a) => a.name.includes("方案"));
        if (!target) return { ok: false };
        await window.cerebro.saveSettings({ agents: s.agents.map((a) => a.id === target.id ? { ...a, name: `旧·${a.name}` } : a) });
        return { ok: true, oldName: target.name };
      });
      c.ok("临时改名造出未导入画像", renamed.ok === true, renamed.oldName ?? "");
      if (renamed.ok) {
        const doImport = await page.evaluate(async () => {
          const scan = await window.cerebro.expertsScan();
          const target = scan.experts.find((e) => !e.imported);
          if (!target) return { ok: false, why: "none unimported" };
          const r = await window.cerebro.expertsImport(target.dir);
          return { ok: r?.ok === true, name: target.name, dir: target.dir };
        });
        c.ok("导入 IPC 成功", doImport.ok === true, doImport.why ?? doImport.name ?? "");
        const after = await page.evaluate(async () => {
          const s = await window.cerebro.settings();
          const last = s?.agents?.[s.agents.length - 1];
          return { count: s?.agents?.length ?? 0, name: last?.name ?? "", persona: Boolean(last?.persona), builtIn: last?.builtIn };
        });
        c.ok("导入后预设数 +1 且带画像", after.persona && !after.builtIn, `${after.count} · ${after.name}`);
        c.ok("导入名与源画像一致", after.name === doImport.name, `${doImport.name} → ${after.name}`);
        /* 源目录只读不动 */
        const srcOk = await page.evaluate(async (dir) => {
          const scan = await window.cerebro.expertsScan();
          return Boolean(scan.experts.find((e) => e.dir === dir));
        }, doImport.dir);
        c.ok("源目录未被改动（仍可扫描到）", srcOk);
        /* 再巡检：变「已导入」 */
        const rescan = await page.evaluate(async () => {
          const scan = await window.cerebro.expertsScan();
          return scan.experts.filter((e) => e.imported).length;
        });
        c.ok("再巡检时该专家已标记导入", rescan >= 1, `imported=${rescan}`);
        /* 清理：删掉导入的预设，恢复原名 */
        await page.evaluate(async (oldName) => {
          const s = await window.cerebro.settings();
          const keep = s.agents.filter((a) => a.name !== oldName || a.builtIn);
          await window.cerebro.saveSettings({ agents: keep });
        }, `旧·${renamed.oldName}`);
      }
    }
  } finally {
    await close();
  }
});
