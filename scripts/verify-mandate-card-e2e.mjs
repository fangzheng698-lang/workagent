/**
 * 真实窗口：点审批卡上的「本会话总是允许」，前缀授权必须进判定链路。
 *
 * 发卡与点击必须拆开。同一次页面调用里既等 IPC 又找按钮，
 * 渲染会被卡住，卡永远出不来。
 */
import { launchApp } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

const app = await launchApp({
  tag: "mandate-card",
  env: { CEREBRO_E2E: "1" },
  readyTimeoutMs: 90_000,
});
if (!app.ready) {
  console.log("⏭️  应用未就绪，审批卡签发未验证");
  await app.close();
  process.exit(2);
}

try {
  const page = app.page;
  await page.locator('[data-nav="chat"]').click().catch(() => {});

  const pending = page.evaluate(() =>
    window.cerebro.e2eGateAwait({ tool: "bash", args: { command: "git status" } }),
  );
  const card = await page.waitForSelector(".approval-card", { timeout: 8_000 }).then(() => true).catch(() => false);
  check("审批卡渲染出来", card);
  if (!card) {
    const diag = await page.evaluate(async () => ({
      page: document.querySelector(".content-page")?.getAttribute("data-page") ?? document.body.innerText.slice(0, 80),
      pending: await window.cerebro.pendingApprovals?.(),
      buttons: [...document.querySelectorAll("button")].map((b) => b.textContent?.trim()).filter(Boolean).slice(0, 12),
    })).catch((e) => String(e));
    console.log("诊断", JSON.stringify(diag));
  } else {
    const always = page.locator(".approve-btn", { hasText: "总是允许" }).first();
    await always.click();
    const first = await pending;
    check("点总是允许后本次放行", first?.outcome === "allowed", first?.reason ?? JSON.stringify(first));
    check("签发了一条授权", first?.mandates?.live === 1, JSON.stringify(first?.mandates));

    const same = await page.evaluate(() =>
      window.cerebro.e2eGate({ tool: "bash", args: { command: "git status --short" } }),
    );
    check("同前缀不再弹卡", same?.outcome === "allowed", JSON.stringify(same));

    const other = await page.evaluate(() =>
      window.cerebro.e2eGate({ tool: "bash", args: { command: "git push origin main" } }),
    );
    check("异前缀仍要审批", other?.outcome === "pending", JSON.stringify(other));
  }
} finally {
  await app.close();
}

process.exit(fails === 0 ? 0 : 1);
