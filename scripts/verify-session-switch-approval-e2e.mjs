/**
 * 真实窗口门禁：一条会话停在审批卡时，点侧栏另一条会话。
 *
 * ## 为什么必须真起窗口
 *
 * 这段回归跨了主进程（busy 判定 / parked runtime）、渲染层状态镜像
 * （settings）和 App 的横幅条件三处。纯函数门禁只能证明「代码长什么样」，
 * 证明不了「点了之后 toast 说什么、横幅在不在、另一条会话能不能发消息」。
 *
 * ## 两段不变量（2026-11-07 放宽 busy 判定后）
 *
 * ① 只挂着审批卡的会话不是「真在跑」：切到 B 必须**真的建出 B 的 runtime**
 *    （能弹 B 自己的卡、能发消息），同时 A 的原卡被 park 住、横幅指向 A、
 *    点横幅接回的是原来那张卡（id 不变）。
 *    42e5d91 用 sessionBusy（含审批）拦新建，把这段能力整个退化成只读查看。
 *
 * ② 42e5d91 的 Script aborted 保护不能跟着松掉：把一条会话标成**真在跑**
 *    时，切到全新会话仍必须返回只读视图（不新建 runtime）。
 */
import { launchApp } from "./e2e-harness.mjs";
import fs from "node:fs";
import path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

/**
 * 侧栏把「同一天的空会话」折叠成一个「展开 N 个」按钮
 * （conversation-label.collapseEmptySidebarConvs）。本门禁一次建两条空目录，
 * 目标行不会直接出现在 DOM 里，必须按真实 UI 点开这个分组。
 */
const revealConv = async (page, id) => {
  const target = `.recent-item[data-conv="${id}"]`;
  let count = await page.locator(target).count();
  if (!count) {
    const expand = page.locator(".recent-item.empty-group");
    await expand.first().waitFor({ timeout: 10_000 }).catch(() => null);
    if (await expand.count()) await expand.first().click().catch(() => {});
    await page.waitForSelector(target, { timeout: 10_000 }).catch(() => null);
    count = await page.locator(target).count();
  }
  return count;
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
  const convC = `switch-gate-C-${Date.now()}`;
  fs.mkdirSync(path.join(convRoot, convB), { recursive: true });
  fs.mkdirSync(path.join(convRoot, convC), { recursive: true });

  /* 先让侧栏把新建目录刷出来（必要时展开空会话分组），再挂审批卡。 */
  const rowB = await revealConv(page, convB);
  const diag = await page.evaluate(async () => ({
    convs: (await window.cerebro.conversations() || []).map((c) => [c.id, c.activity]),
    rows: [...document.querySelectorAll(".recent-item[data-conv]")].map((el) => el.getAttribute("data-conv")),
  }));
  check("侧栏能点到会话 B", rowB > 0,
    `${rowB} 行 root=${convRoot} exists=${fs.existsSync(path.join(convRoot, convB))} convs=${JSON.stringify(diag.convs)} rows=${JSON.stringify(diag.rows)}`);

  const hold = await page.evaluate(
    (cmd) => window.cerebro.e2eHoldApproval(cmd),
    "echo switch-gate-hold",
  );
  check("A 弹出审批卡", hold?.ok === true, hold?.error || hold?.id || "");
  const cardBefore = await page.waitForSelector(".approval-card", { timeout: 8_000 })
    .then(() => true).catch(() => false);
  check("审批卡钉在输入框上方", cardBefore);

  if (rowB > 0) {
    /* ── ① 等审批不阻塞另一条会话 ── */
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
    check("切到 B 是真正切换，不是只读查看", after.toast.includes("已切换到会话"), after.toast);
    check("出现「会话需要你的确认」横幅", after.banner.includes("会话需要你的确认"), after.banner.replace(/\s+/g, " "));
    check("横幅指向待审批的 A", after.banner.includes(convA), after.banner.replace(/\s+/g, " "));
    check("B 的视图里不残留 A 的审批卡", after.card === 0, `${after.card} 张`);
    check("本地高亮跟着正在看的 B", after.selected === convB, after.selected);
    check("settings 镜像同步到 B", after.settingsId === convB, String(after.settingsId));
    check("A 在列表里仍是 confirming", after.activities.some(([id, a]) => id === convA && a === "confirming"), JSON.stringify(after.activities));

    /* 核心：B 必须真的有 runtime，不是 viewedOnly 的空壳 */
    const holdB = await page.evaluate(
      (cmd) => window.cerebro.e2eHoldApproval(cmd),
      "echo switch-gate-B-hold",
    );
    check("B 有独立 runtime，能弹自己的审批卡", holdB?.ok === true, holdB?.error || holdB?.id || "");
    const pendingB = await page.evaluate(() => window.cerebro.pendingApprovals());
    check("B 的待审批里没有 A 那张卡", !pendingB.some((a) => a.id === hold.id),
      `B=${pendingB.map((a) => a.id).join(",")} A=${hold.id}`);
    /* B 的卡先处理掉，免得两条都 confirming 时横幅挑中 B */
    await page.evaluate((id) => window.cerebro.approve(id, "deny"), holdB.id).catch(() => {});
    await page.waitForTimeout(600);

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
    } else {
      check("点横幅回到 A", false, "横幅没出现，后续断言无法执行");
    }

    /* ── ② 真在跑时仍必须只读（Script aborted 保护不回退） ── */
    const marked = await page.evaluate(() => window.cerebro.e2eHoldExecution(true));
    check("测试钩子能把当前会话标成真在跑", marked?.ok === true, marked?.error || "");
    const rowC = await revealConv(page, convC);
    check("侧栏能点到会话 C", rowC > 0, `${rowC} 行`);
    if (rowC === 0) throw new Error("C 行不可点，保护段无法验证");
    await page.locator(`.recent-item[data-conv="${convC}"]`).first().click();
    /*
     * toast 只活 2.8s，而只读切换要等 start + hydrateHistory 才 notify。
     * 固定 sleep 会撞上「还没弹出」或「已经消失」，这里轮询捕获出现过的文本。
     */
    const toastSeen = await page.evaluate(async () => {
      for (let i = 0; i < 40; i++) {
        const t = document.querySelector(".toast")?.innerText || "";
        if (t.includes("已查看会话")) return t;
        await new Promise((r) => setTimeout(r, 200));
      }
      return document.querySelector(".toast")?.innerText || "";
    });
    const guard = await page.evaluate(async () => ({
      settingsId: (await window.cerebro.settings())?.conversationId,
      hold: await window.cerebro.e2eHoldApproval("echo should-not-run"),
    }));
    check("真在跑时切到新会话仍返回只读查看", toastSeen.includes("已查看会话"), toastSeen);
    check("只读视图只换视图，settings 跟着 C", guard.settingsId === convC, String(guard.settingsId));
    check("只读视图没有新建 runtime", guard.hold?.ok === false, JSON.stringify(guard.hold));
    /* 清理 debug 标记：先切回 A，再复位 */
    await page.locator(".confirm-banner").first().click().catch(() => {});
    await page.waitForTimeout(1_200);
    await page.evaluate(() => window.cerebro.e2eHoldExecution(false)).catch(() => {});
  }
} finally {
  await app.close();
}

if (fails) process.exit(1);
console.log("待审批会话切走/切回横幅 + 真执行态保护通过");
