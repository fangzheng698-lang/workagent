/**
 * 同一个 Cortex 里的多会话状态。
 *
 * 不另开应用。一条会话停在审批弹窗，再切到另一条也停在审批弹窗。
 * 两条都还在等时必须是黄点。放行后跑起来是蓝点，结束后回到日期。
 * 从「查看会话」切回时，原来那张审批卡必须还在，不能另开一条卡住。
 */
import { launchApp } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

const toneOf = async (page, id) => page.evaluate((cid) => {
  const row = document.querySelector(`.recent-item[data-conv="${cid}"]`);
  if (!row) return "missing";
  const dot = row.querySelector(".recent-run");
  if (!dot) return "none";
  if (dot.classList.contains("confirm") || row.querySelector(".recent-pending")) return "confirm";
  if (dot.classList.contains("done")) return "done";
  return "running";
}, id);

const waitTone = async (page, id, want, ms = 12000) => {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    last = await toneOf(page, id).catch(() => "missing");
    if (last === want) return last;
    await page.waitForTimeout(400);
  }
  return last;
};

const ids = async (page) => page.evaluate(async () => {
  const list = await window.cerebro.conversations();
  const active = (list || []).find((c) => c.active)?.id || "";
  const rows = [...document.querySelectorAll(".recent-item[data-conv]")].map((el) => el.getAttribute("data-conv"));
  return { current: active, all: (list || []).map((c) => c.id), rows };
});

const tag = `status-${Date.now()}`;
const longCmd = [
  `echo status-hold-${tag}`,
  "python3 - <<'EOF'",
  "print('line-2')",
  "print('line-3-visible-only-on-hover')",
  "EOF",
].join("\n");

const app = await launchApp({ tag, env: { CEREBRO_E2E: "1" } });
try {
  if (!app.ready) {
    console.log("⏭️  应用未就绪，同一应用多会话状态未验证");
    process.exit(2);
  }
  const page = app.page;
  const first = await ids(page);
  const convA = first.current;
  check("当前会话已出现在侧栏", Boolean(convA) && first.all.includes(convA), convA);

  const holdA = await page.evaluate((cmd) => window.cerebro.e2eHoldApproval(cmd), longCmd);
  check("会话 A 弹出审批", holdA?.ok === true, holdA?.error || holdA?.id || "");
  const cardA = await page.waitForSelector(".approval-card", { timeout: 8000 }).then(() => true).catch(() => false);
  check("会话 A 的审批弹窗还在", cardA);
  const yellowA = await waitTone(page, convA, "confirm");
  check("会话 A 等审批时是黄点", yellowA === "confirm", yellowA);

  await page.getByRole("button", { name: "新建任务（发出第一条消息时才创建会话）" }).click();
  await page.locator(".composer textarea").fill("只回复一个字：好。不要调用任何工具。");
  await page.locator(".composer textarea").press("Enter");
  /**
   * 30s → 90s：ADR-0017 后每次新建会话都要 fork 一个宿主进程并冷启动
   * SDK（实测 2-6s），配真实网关（grok）首轮还要等模型。20s 在真模型
   * 场景频繁超时，超时后 convB 为空会一路把后面 5 条断言带红。
   */
  /**
   * 判定用 snapshot().conversationId（主进程 runtime 的权威值），不用
   * conversations().active —— ADR-0017 新建会话要经历「旧宿主 park →
   * 新宿主 init」的空窗，这段窗口期列表只能回缓存（active 为空），
   * 用列表判会把成功的新建读成失败。
   */
  await page.waitForFunction(async (prev) => {
    const snap = await window.cerebro.snapshot().catch(() => null);
    return Boolean(snap?.conversationId) && snap.conversationId !== prev;
  }, convA, { timeout: 90_000 }).catch(() => null);
  /* 列表随后补上（宿主扫描目录有延迟），等它出现再断言侧栏。 */
  await page.waitForFunction(async (prev) => {
    const list = await window.cerebro.conversations().catch(() => []);
    const act = (list || []).find((c) => c.active)?.id || "";
    return Boolean(act) && act !== prev;
  }, convA, { timeout: 30_000 }).catch(() => null);

  const second = await ids(page);
  const convB = second.current;
  check("同一应用里切出了另一条会话", Boolean(convB) && convB !== convA, `${convA} -> ${convB}`);
  const holdB = await page.evaluate((cmd) => window.cerebro.e2eHoldApproval(cmd), `echo status-b-${tag}`);
  check("会话 B 弹出审批", holdB?.ok === true, holdB?.error || "");
  const cardB = await page.waitForSelector(".approval-card", { timeout: 8000 }).then(() => true).catch(() => false);
  check("切到 B 后审批弹窗仍在", cardB);

  const yellowB = await waitTone(page, convB, "confirm");
  const stillA = await waitTone(page, convA, "confirm");
  check("当前会话 B 等审批时是黄点", yellowB === "confirm", yellowB);
  check("切走后会话 A 仍是黄点", stillA === "confirm", stillA);

  /*
   * 运行中 / 等确认不是分组：会话留在原来的项目 / 最近里，靠行内状态点表达。
   * 曾经单列「运行中」区块还做横切副本，同一条会话画成两行同名、
   * 同高亮、同状态点的行。删掉分组后，状态点仍必须看得见。
   */
  const dup = await page.evaluate(([a, b]) => {
    const rows = [...document.querySelectorAll(".recent-item[data-conv]")];
    const count = (id) => rows.filter((el) => el.getAttribute("data-conv") === id).length;
    const laneLive = document.querySelectorAll('[data-lane="live"]').length;
    const laneLabels = [...document.querySelectorAll(".section-label.lane")]
      .map((el) => el.textContent || "");
    const plainWithDot = (id) => {
      const row = rows.find((el) => el.getAttribute("data-conv") === id);
      return Boolean(row && !row.closest("[data-lane]") && row.querySelector(".recent-run.confirm"));
    };
    return {
      a: count(a), b: count(b), laneLive, laneLabels,
      plainA: plainWithDot(a), plainB: plainWithDot(b),
    };
  }, [convA, convB]);
  check("★ 等确认的会话在侧栏只出现一行", dup.a === 1 && dup.b === 1, `A=${dup.a} 行 B=${dup.b} 行`);
  check("★ 没有「运行中」独立分组",
    dup.laneLive === 0 && !dup.laneLabels.some((t) => t.includes("运行中")),
    JSON.stringify(dup.laneLabels));
  check("★ 两条等确认会话留在普通列表里，行内黄点可见",
    dup.plainA && dup.plainB, `A=${dup.plainA} B=${dup.plainB}`);

  await page.locator(".profile.as-btn, .profile-mini").first().click();
  await page.getByRole("menuitem", { name: "通用" }).click();
  const banner = await page.waitForSelector(".confirm-banner", { timeout: 8000 }).then(() => true).catch(() => false);
  check("离开当前会话后出现查看会话", banner);
  await page.locator(".confirm-banner").click();
  await page.waitForFunction(async (id) => {
    const list = await window.cerebro.conversations();
    return (list || []).find((c) => c.active)?.id === id;
  }, convA, { timeout: 15000 }).catch(() => null);
  const backCard = await page.waitForSelector(".approval-card", { timeout: 8000 }).then(() => true).catch(() => false);
  check("从查看会话切回后，审批弹窗还在", backCard);
  const pendingBack = await page.evaluate(async () => {
    const list = await window.cerebro.conversations();
    const active = (list || []).find((c) => c.active)?.id || "";
    const pending = await window.cerebro.pendingApprovals();
    const banner = document.querySelector(".confirm-banner")?.innerText || "";
    return { active, pending, banner };
  });
  check(
    "切回的是原来那张审批，不是新建一条",
    pendingBack.active === convA && pendingBack.pending.some((a) => a.id === holdA.id),
    `active=${pendingBack.active} pending=${pendingBack.pending.map((a) => a.id).join(",")} banner=${pendingBack.banner.replace(/\s+/g, " ")}`,
  );
  const backTone = await waitTone(page, convB, "confirm");
  check("切回 A 时，B 继续是黄点", backTone === "confirm", backTone);

  /*
   * CommandPeek 的 `code.tool-line-arg` 只渲染首行预览，全文在 hover 后
   * portal 出来的 `.cmd-peek pre` 里。旧断言找「含 line-3 的代码行」，
   * 在截断渲染之后永远找不到 —— 改成按首行定位、悬停后读 peek 全文。
   */
  const peek = await page.evaluate(async (needle) => {
    const arg = [...document.querySelectorAll(".tool-line-arg")]
      .find((el) => (el.textContent || "").includes(needle));
    if (!arg) return { ok: false, text: "没有被截断的命令行" };
    /* 横幅会盖住这一行，playwright 的 hover 被拦截；React 的 onMouseEnter 由 mouseover 合成 */
    arg.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const card = document.querySelector(".cmd-peek");
    return { ok: Boolean(card), text: card?.innerText || "" };
  }, `status-hold-${tag}`);
  check("截断命令悬停后显示全文", peek.ok && peek.text.includes("line-3-visible-only-on-hover"), peek.text.slice(0, 80));

  await page.evaluate((id) => window.cerebro.approve(id, "allow"), holdA.id);
  await page.waitForFunction(() => document.querySelectorAll(".approval-card").length === 0, { timeout: 8000 }).catch(() => null);
  const prompt = page.evaluate(() => window.cerebro.prompt("只回复一个字：好。不要调用任何工具。"));
  const blue = await waitTone(page, convA, "running", 15000);
  check("放行后、任务还在跑时是蓝点", blue === "running", blue);
  const otherStill = await toneOf(page, convB);
  check("另一条还在弹窗审批，继续是黄点", otherStill === "confirm", otherStill);

  await page.evaluate(() => window.cerebro.abort()).catch(() => {});
  await prompt.catch(() => {});
  const quiet = await waitTone(page, convA, "none");
  check("任务结束后回到日期，不再显示状态点", quiet === "none", quiet);

  /* 四段互斥后同一会话只有一行；.first() 只是防止别处再引入重复行时脚本崩掉。 */
  await page.locator(`.recent-item[data-conv="${convB}"]`).first().click();
  /*
   * 点完要等切换真正落地再点审批：ADR-0017 新建/接回宿主都要 init，
   * 同一帧内 approve 会撞在窗口期上（主进程已加 waitForRuntime 兜底，
   * 这里仍等一步，让断言看的是"拒绝之后"的状态而不是"还在切"）。
   */
  await page.waitForFunction(async (want) => {
    const snap = await window.cerebro.snapshot().catch(() => null);
    return snap?.conversationId === want;
  }, convB, { timeout: 30_000 }).catch(() => null);
  await page.evaluate((id) => window.cerebro.approve(id, "deny"), holdB.id);
  const quietB = await waitTone(page, convB, "none");
  check("拒绝审批后回到日期，不再显示黄点", quietB === "none", quietB);
} finally {
  await app.close();
}

if (fails) process.exit(1);
console.log("同一应用多会话状态点通过");
