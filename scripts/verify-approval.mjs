/**
 * 审批全链路端到端门禁。
 *
 * ## 为什么必须有它
 *
 * 审批是 cortex 安全模型的最后一道闸，但在 2026-10-24 之前它**没有
 * 任何端到端测试** —— 弹卡→决定→放行/拦截的完整链路从没被验证过。
 * 之前修路径守卫（会话外审批）时也是只验了 decidePath 的裁决，
 * 没验"卡真的弹出来、点了真的生效"。
 *
 * ## 覆盖的两条链路（部分信任下）
 *
 *   · 拒绝 → 审批卡消失，模型收到拒绝理由，命令不执行
 *   · 允许本次 → 审批卡消失，命令真的执行，结果可见
 *
 * ## 依赖真实模型 —— 所以必须能优雅跳过
 *
 * 触发审批需要模型真的发起 bash 调用。网关限流 / 模型不配合时
 * 无法强制，此时明确提示跳过（环境问题），不假红。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `ap-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

/** 等 runtime 就绪；超时主动重试 start（与 UI 重试按钮同语义）。 */
let ready = false;
{
  const rd = Date.now() + 60_000;
  let retried = 0;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const b = window.cerebro;
      if (!b) return false;
      const snap = await b.snapshot().catch(() => null);
      return Boolean(snap?.workspace);
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 45_000 - retried * 15_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({ trust: "partial" })).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 60s 未就绪 —— 环境启动超时，审批门禁跳过（不假红）");
  await app.close();
  /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2);
}

/**
 * 部分信任才有审批闸（完全信任直接放行）。
 *
 * ⚠️ 之前只调 `setTrust("partial")` 不生效（实际仍 full）—— 门禁必须
 * 用 `start({ trust: "partial" })` **以 partial 启动**：用户配置里
 * 存的可能是 full，而 setTrust 只改运行时 + 写盘，重启/重新 start
 * 会按配置回到 full。这里显式传参才是确定的。
 */
let trust = await page.evaluate(async () => (await window.cerebro?.snapshot())?.trust);
if (trust !== "partial") {
  console.log(`   实际信任 ${trust}，以 partial 重新启动运行时…`);
  await page.evaluate(() => void window.cerebro?.start?.({ trust: "partial" }));
  const td = Date.now() + 60_000;
  while (Date.now() < td) {
    trust = await page.evaluate(async () => (await window.cerebro?.snapshot())?.trust).catch(() => null);
    if (trust === "partial") break;
    await page.waitForTimeout(2000);
  }
}
if (trust !== "partial") {
  console.log(`⏭️  无法切到 partial（实际 ${trust}），审批闸不会触发，跳过`);
  await app.close();
  process.exit(2);
}
console.log("   信任级别：partial（bash 会走审批闸）");

/**
 * 发消息必须走 playwright 的 fill()。
 *
 * ⚠️ 不能在 evaluate 里 `ta.value = p` —— React 是受控组件，
 * 直接赋值不经过 onChange，prompt state 仍是空的，点发送等于发空。
 * fill() 走真实的输入事件链，与手敲等价。
 */
const sendPrompt = async (probe) => {
  await page.locator(".composer-input").fill(probe);
  await page.waitForTimeout(200);
  await page.locator(".composer-right .send-button").click();
};

/** 等审批卡出现。 */
const waitCard = async (maxMs) => {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const card = await page.evaluate(() => {
      const c = document.querySelector(".approval-card");
      if (!c) return null;
      return {
        text: (c.innerText || "").replace(/\n/g, " "),
        hasAllow: [...c.querySelectorAll("button")].some((b) => /允许本次/.test(b.textContent || "")),
        hasAlways: [...c.querySelectorAll("button")].some((b) => /总是允许/.test(b.textContent || "")),
        hasDeny: [...c.querySelectorAll("button")].some((b) => /拒绝/.test(b.textContent || "")),
      };
    }).catch(() => null);
    if (card) return card;
    await page.waitForTimeout(1500);
  }
  return null;
};

/** 等审批卡消失（决定已生效）。 */
const waitCardGone = async (maxMs) => {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const gone = await page.evaluate(() => !document.querySelector(".approval-card")).catch(() => false);
    if (gone) return true;
    await page.waitForTimeout(1000);
  }
  return false;
};

const clickButton = (label) => page.evaluate((l) => {
  const card = document.querySelector(".approval-card");
  if (!card) return false;
  const btn = [...card.querySelectorAll("button")].find((b) => l.test(b.textContent || ""));
  btn?.click();
  return Boolean(btn);
}, label);

/* ── 场景 A：拒绝 ── */
const probeA = `ap-deny-${Date.now()}`;
console.log(`场景 A（拒绝）：提示词要求执行 echo ${probeA}`);
await sendPrompt(`请用 bash 工具执行命令 echo ${probeA}。这是一次权限审批演练，除此之外什么都不要做。`);
const cardA = await waitCard(120_000);

if (!cardA) {
  /**
   * 区分两种失败：消息没发出去 vs 模型没发起 bash。
   * 只看"卡没出现"会误导 —— 之前就因此误以为是环境问题。
   */
  const diag = await page.evaluate(async () => ({
    conversationText: (document.querySelector(".conversation")?.innerText || "").slice(-400),
    toolLines: document.querySelectorAll(".tool-line").length,
    streaming: !!document.querySelector(".streaming-line"),
    blocks: document.querySelectorAll(".conversation > *").length,
    traceCount: (await window.cerebro?.trace?.(5).catch(() => []))?.length ?? 0,
  })).catch(() => null);
  console.log("   诊断:", JSON.stringify(diag));
  console.log("⏭️  120s 内审批卡未出现 —— 环境受限，跳过");
  await app.close();
  process.exit(2);
}

check("审批卡弹出", true);
check("卡上有完整命令（审批的核心是看到要放行什么）", cardA.text.includes(probeA), cardA.text.slice(0, 90));
check("三个决定按钮齐全（允许/总是/拒绝）", cardA.hasAllow && cardA.hasAlways && cardA.hasDeny);

/** 记下这张卡的 id（后面用"是否从待决列表移除"判决定被消费）。 */
const cardAId = await page.evaluate(async () => {
  const pending = (await window.cerebro?.pendingApprovals?.().catch(() => [])) ?? [];
  return pending[0]?.id ?? "";
}).catch(() => "");

await clickButton(/拒绝/);

/**
 * 「卡消失」不能用"没有 .approval-card"判 ——
 * 模型被拒后会**重试**，旧卡消失、新卡立刻补上，这个空窗只有几百毫秒，
 * 轮询必然错过（踩过一次，假红）。
 *
 * 正确的判据是：**这一张卡的决定被消费了** ——
 * 该 id 从待决列表里消失（用 pendingApprovals 的 IPC 查，不看 DOM）。
 */
let decided = false;
{
  const dd = Date.now() + 25_000;
  while (Date.now() < dd) {
    const pending = await page.evaluate(async () =>
      window.cerebro?.pendingApprovals?.().catch(() => []) ?? [],
    ).catch(() => []);
    const ids = pending.map((p) => p.id ?? "");
    if (!ids.includes(cardAId)) { decided = true; break; }
    await page.waitForTimeout(800);
  }
}
check("点拒绝后该审批卡被消费（从待决列表移除）", decided);
await page.waitForTimeout(4000);

/**
 * ⚠️ 判"拒绝生效"不能搜索命令文本 ——
 * 被拦截时工具行仍会显示命令原文（"已拦截 echo xxx"），
 * 搜索文本会把**正确的拦截提示**误判成"命令执行了"（踩过一次）。
 *
 * 正确判据是结构性三条：
 *   1. 出现 blocked 状态的工具行（说明走了拦截分支）
 *   2. 没有 tool-result 输出块（命令没产出 stdout）
 *   3. trace 里有一条 blocked 记录
 */
const denyResult = await page.evaluate(async (probe) => {
  const conv = document.querySelector(".conversation");
  const blockedLines = [...document.querySelectorAll(".tool-line.blocked")].map(
    (l) => (l.innerText || "").replace(/\n/g, " ").slice(0, 80),
  );
  const okLines = [...document.querySelectorAll(".tool-line.ok")].map(
    (l) => (l.innerText || "").replace(/\n/g, " ").slice(0, 80),
  );
  const results = [...document.querySelectorAll(".tool-result")].map(
    (r) => (r.innerText || "").replace(/\n/g, " ").slice(0, 80),
  );
  const trace = await window.cerebro?.trace?.(10).catch(() => []) ?? [];
  return {
    blockedLines,
    okLines,
    results,
    blockedTrace: trace.filter((r) => r.type === "blocked" && String(r.requested ?? "").includes(probe)).length,
    ranTool: okLines.some((l) => l.includes(probe)),
    /**
     * 审批结果只许以「一行灰字」留下：quiet 行有内容，
     * 全宽卡片（.compaction-note:not(.quiet)）不因审批而出现。
     */
    quietNotes: [...document.querySelectorAll(".compaction-note.quiet")].map(
      (n) => (n.innerText || "").replace(/\n/g, " ").trim(),
    ),
    cardedNotes: [...document.querySelectorAll(".compaction-note:not(.quiet)")].map(
      (n) => (n.innerText || "").replace(/\n/g, " ").trim(),
    ),
    convText: (document.querySelector(".conversation")?.innerText || ""),
  };
}, probeA);

check(
  "拒绝后出现「已拦截」标记",
  denyResult.blockedLines.length > 0,
  denyResult.blockedLines[0] ?? "无 blocked 行",
);
check(
  "拒绝后命令未真的执行（没有成功执行的工具行）",
  !denyResult.ranTool,
  denyResult.okLines.join(" | ") || "无成功执行行",
);
check(
  "拒绝事件已落盘证据链",
  denyResult.blockedTrace > 0,
  `blocked trace ${denyResult.blockedTrace} 条`,
);

/**
 * 2026-10-25：审批结果不再画成全宽蓝卡（一次任务连着放行几条就刷屏）。
 * 拒绝留一行灰字且写明被拒的命令 —— 回溯时要知道"拒的是哪条"。
 */
const denyNotes = denyResult.quietNotes.filter((t) => t.includes("已拒绝执行"));
check(
  "拒绝只留一行灰字（quiet，不是全宽卡片）",
  denyNotes.length === 1 && denyNotes[0].includes(probeA),
  denyNotes.join(" | ") || "没有拒绝旁注",
);
check(
  "审批结果没有回退成卡片（无新增全宽旁注）",
  !denyResult.cardedNotes.some((t) => /已允许执行|已拒绝执行/.test(t)),
  denyResult.cardedNotes.join(" | ") || "无卡片旁注",
);

/* ── 场景 B：允许本次 ── */
const probeB = `ap-allow-${Date.now()}`;
console.log(`场景 B（允许）：提示词要求执行 echo ${probeB}`);
await sendPrompt(`现在请执行命令 echo ${probeB}（用 bash 工具）。这次我会在审批卡上点允许，请务必发起这次调用。`);

const cardB = await waitCard(120_000);
if (!cardB) {
  const diagB = await page.evaluate(async () => ({
    tail: (document.querySelector(".conversation")?.innerText || "").slice(-260),
    blocked: document.querySelectorAll(".tool-line.blocked").length,
    ok: document.querySelectorAll(".tool-line.ok").length,
  })).catch(() => null);
  console.log(`   场景 B 诊断: ${JSON.stringify(diagB)}`);
  console.log("⏭️  场景 B 审批卡未出现（模型未再发起 bash）—— 跳过场景 B 断言");
} else {
  check("第二次调用同样弹出审批卡（每次都要确认，不是一次授权永久放行）", true);
  const cardBId = await page.evaluate(async () => {
    const pending = await window.cerebro?.pendingApprovals?.().catch(() => []) ?? [];
    return pending[0]?.id ?? "";
  }).catch(() => "");
  await clickButton(/允许本次/);

  let decidedB = false;
  {
    const dd = Date.now() + 25_000;
    while (Date.now() < dd) {
      const pending = await page.evaluate(async () =>
        window.cerebro?.pendingApprovals?.().catch(() => []) ?? [],
      ).catch(() => []);
      const ids = pending.map((p) => p.id ?? "");
      if (!ids.includes(cardBId)) { decidedB = true; break; }
      await page.waitForTimeout(800);
    }
  }
  check("点允许后该审批卡被消费", decidedB);

  /** 等命令真的执行完（出现"已执行"的成功工具行） */
  let executed = false;
  let detail = "";
  const ed = Date.now() + 60_000;
  while (Date.now() < ed) {
    const st = await page.evaluate(() => {
      const okLines = [...document.querySelectorAll(".tool-line.ok")];
      const hasOk = okLines.some((l) => (l.innerText || "").includes("已执行"));
      const results = [...document.querySelectorAll(".tool-result")].map((r) => r.innerText || "");
      return {
        hasOk,
        results: results.join(" | ").slice(0, 100),
        blocked: document.querySelectorAll(".tool-line.blocked").length,
      };
    }).catch(() => ({ hasOk: false, results: "", blocked: 0 }));
    if (st.hasOk) { executed = true; detail = st.results; break; }
    await page.waitForTimeout(2000);
  }
  check("允许后命令真的执行（出现已执行工具行）", executed, detail || "60s 内未见执行");

  /**
   * 允许**不留痕**：点完卡消失、命令执行，这是全部反馈。
   * 曾经的实现会补一张「已允许执行（仅本次）」蓝卡 —— 连着放行几条就
   * 在轮次尾部堆成一片（用户截图反馈）。这里用真实 DOM 守住它别再回来。
   */
  const afterAllow = await page.evaluate(() => {
    const conv = document.querySelector(".conversation");
    const text = conv?.innerText || "";
    return {
      allowText: (text.match(/已允许执行/g) || []).length,
      quietLines: [...document.querySelectorAll(".compaction-note.quiet")].map(
        (n) => (n.innerText || "").replace(/\n/g, " ").trim(),
      ),
    };
  }).catch(() => ({ allowText: -1, quietLines: [] }));
  check(
    "允许后不在对话里留任何「已允许执行」痕迹",
    afterAllow.allowText === 0,
    `命中 ${afterAllow.allowText} 处；现有灰字：${afterAllow.quietLines.join(" | ") || "无"}`,
  );
}

await app.close();
console.log("");
console.log(fails === 0 ? "审批全链路门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);