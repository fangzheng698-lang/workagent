/**
 * 真实窗口门禁：一条会话停在审批卡时，点侧栏另一条会话。
 *
 * ## 为什么必须真起窗口
 *
 * 2026-11-07 的回归跨了主进程（viewedOnly）、渲染层状态镜像（settings）
 * 和 App 的横幅条件三处。纯函数门禁只能证明「代码长什么样」，
 * 证明不了「点了之后 toast 说什么、横幅在不在、审批卡画在哪条会话上」。
 *
 * ## 复现路径（修前）
 *
 * A 挂审批 → 点 B：toast「切换失败：未知错误」、无横幅、
 * A 的审批卡仍画在 B 的历史上、本地 settings.conversationId 没跟着变。
 * 根因：usePiRuntime.switchConversation 把 "view" 返回成 false。
 *
 * ## 修后不变量
 *
 * 1. 切换被报成成功（只读查看也要说明白）；
 * 2. 顶部出现「会话需要你的确认 / A / 查看会话」横幅；
 * 3. B 的只读视图里不画 A 的审批卡（runtime 为 null，卡点了也不生效）；
 * 4. 点横幅回到 A，恢复的是**原来那张**审批卡（id 不变，不新开一轮）。
 */
import { launchApp } from "./e2e-harness.mjs";
import fs from "node:fs";
import path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

const app = await launchApp({
  tag: "switch-approval",
  env: { CEREBRO_E2E: "1" },
  readyTimeoutMs: 60_000,
});
if (!app.ready) {
  console.log("⏭️  应用未就绪，切会话审批横幅未验证");
  await app.close();
  process.exit(2);
}
const page = app.page;

try {
  const snap = await page.evaluate(async () => ({
    snap: await window.cerebro.snapshot(),
    convs: await window.cerebro.conversations(),
  }));
  const convA = snap.convs.find((c) => c.active)?.id || snap.snap?.conversationId || "";
  check("拿到当前会话 A", Boolean(convA), convA);

  /** workspace = <租户根>/_conversations/<A>，列表扫的是它的上一级。 */
  const convRoot = path.dirname(snap.snap?.workspace || app.ws);
  const convB = `switch-gate-B-${Date.now()}`;
  fs.mkdirSync(path.join(convRoot, convB), { recursive: true });

  const hold = await page.evaluate(
    (cmd) => window.cerebro.e2eHoldApproval(cmd),
    "echo switch-gate-hold",
  );
  check("A 弹出审批卡", hold?.ok === true, hold?.error || hold?.id || "");
  const cardBefore = await page.waitForSelector(".approval-card", { timeout: 8_000 })
    .then(() => true).catch(() => false);
  check("审批卡钉在输入框上方", cardBefore);

  await page.waitForSelector(`.recent-item[data-conv="${convB}"]`, { timeout: 10_000 })
    .catch(() => null);
  const rowB = await page.locator(`.recent-item[data-conv="${convB}"]`).count();
  check("侧栏能点到会话 B", rowB > 0, `${rowB} 行`);

  if (rowB > 0) {
    await page.locator(`.recent-item[data-conv="${convB}"]`).first().click();
    await page.waitForTimeout(2_000);

    const after = await page.evaluate(async () => ({
      toast: document.querySelector(".toast")?.innerText || "",
      banner: document.querySelector(".confirm-banner")?.innerText || "",
      card: document.querySelectorAll(".approval-card").length,
      selected: document.querySelector(".recent-item.selected")?.getAttribute("data-conv") || "",
      settingsId: (await window.cerebro.settings())?.conversationId,
      activities: (await window.cerebro.conversations() || []).map((c) => [c.id, c.activity]),
    }));
    check("切换不再报『未知错误』", after.toast.startsWith("切换失败") === false, after.toast);
    check("只读查看有明确提示", after.toast.includes("已查看会话"), after.toast);
    check("出现「会话需要你的确认」横幅", after.banner.includes("会话需要你的确认"), after.banner.replace(/\s+/g, " "));
    check("横幅指向待审批的 A", after.banner.includes(convA), after.banner.replace(/\s+/g, " "));
    check("B 的只读视图里不残留 A 的审批卡", after.card === 0, `${after.card} 张`);
    check("本地高亮跟着正在看的 B", after.selected === convB, after.selected);
    check("settings 镜像同步到 B", after.settingsId === convB, String(after.settingsId));
    check("A 在列表里仍是 confirming", after.activities.some(([id, a]) => id === convA && a === "confirming"), JSON.stringify(after.activities));

    const banner = await page.locator(".confirm-banner").count();
    if (banner) {
      await page.locator(".confirm-banner").click();
      await page.waitForTimeout(2_000);
      const back = await page.evaluate(async () => ({
        card: document.querySelectorAll(".approval-card").length,
        settingsId: (await window.cerebro.settings())?.conversationId,
        pending: (await window.cerebro.pendingApprovals() || []).map((a) => a.id),
        banner: document.querySelector(".confirm-banner")?.innerText || "",
      }));
      check("点横幅回到 A", back.settingsId === convA, String(back.settingsId));
      check("原审批卡恢复，不是新开一张", back.card === 1 && back.pending.includes(hold.id),
        `card=${back.card} pending=${back.pending.join(",")}`);
      check("回到 A 后横幅收起", back.banner === "", back.banner.replace(/\s+/g, " "));
    }
  }
} finally {
  await app.close();
}

if (fails) process.exit(1);
console.log("待审批会话切走/切回横幅通过");
