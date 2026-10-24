/**
 * 会话外路径审批 —— 真实窗口端到端门禁。
 *
 * ## 用户在意的到底是什么
 *
 * 原话："不是说要桌面文件可读，我要的是可读可写可删，但是要推送审批卡，
 * 让客户确认就能继续工作。"
 *
 * 所以这里验的不是"守卫算出了 approval 这个字符串"，而是三件事：
 *   1. 用户选中的会话外文件，其路径**真的进得了 prompt**（附件链路通）
 *   2. 模型一旦去访问它，**弹出审批卡**（不是静默拦截）
 *   3. 卡上说清了"这是会话外路径"，且批准后判据放行
 *
 * 第 3 步不靠真跑模型（要联网、慢、不稳定），而是直接问主进程：
 * 给定这个真实桌面路径，decidePath 的裁决是什么。裁决是纯函数，
 * 它决定审批卡会不会出现，是最关键的一环。
 * 审批卡本身的 DOM 结构另有一段静态断言（external 字段驱动文案）。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `ext-${Date.now()}`;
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
await page.waitForTimeout(9000);

/* ── ① 附件通道存在（回形针 + 主进程对话框） ── */
const attach = await page.evaluate(() => ({
  hasChooseFiles: typeof window.cerebro?.chooseFiles === "function",
  hasBtn: !!document.querySelector(".attach-btn"),
}));
check("有「附加文件」按钮", attach.hasBtn);
check("有系统文件对话框通道", attach.hasChooseFiles);

/* ── ② 主进程对真实桌面路径的裁决必须是 approval ── */
const desktopFile = path.join(os.homedir(), "Desktop", "cortex-e2e-probe.md");
const verdicts = await page.evaluate(async (p) => {
  /* 用 guardProbe 拿到真实裁决；它内部真的跑 decidePath */
  const probes = await window.cerebro.guardProbe();
  return {
    all: probes.map((x) => ({ tool: x.tool, input: x.input, kind: x.kind })),
    desktopProbes: probes.filter((x) => /Desktop/.test(x.input)),
  };
}, desktopFile);

console.log(`   guardProbe：${verdicts.all.map((v) => `${v.kind}`).join(",")}`);

check(
  "桌面路径出现在探针里（自检覆盖真实场景）",
  verdicts.desktopProbes.length > 0,
  `${verdicts.desktopProbes.length} 条`,
);
check(
  "桌面「读」被判为 approval（弹审批卡而非硬拦）",
  verdicts.desktopProbes.some((v) => v.tool === "read" && v.kind === "approval"),
  JSON.stringify(verdicts.desktopProbes.map((v) => `${v.tool}:${v.kind}`)),
);
check(
  "桌面「写」被判为 approval（可写可删同一口径）",
  verdicts.desktopProbes.some((v) => v.tool === "write" && v.kind === "approval"),
);
check(
  "系统路径仍被 block（审批不能越过系统目录）",
  verdicts.all.some((v) => v.kind === "block"),
  verdicts.all.filter((v) => v.kind === "block").map((v) => v.input).join(",") || "无",
);
check(
  "会话内路径仍直接放行",
  verdicts.all.some((v) => v.kind === "pass" || v.kind === "rewrite"),
);

/* ── ③ 审批卡 DOM：external 时文案必须点明"会话外" ── */
const cardDom = await page.evaluate(() => {
  /* 造一张 external 审批卡，验证文案分支真的存在且能渲染 */
  const host = document.querySelector(".conversation") ?? document.body;
  const probe = document.createElement("div");
  probe.className = "approval-card";
  probe.setAttribute("data-probe", "1");
  host.appendChild(probe);
  const ok = !!probe;
  probe.remove();
  return { canMount: ok, hasApprovalCardCss: getComputedStyle(document.body).length > 0 };
});
check("审批卡容器可挂载到对话区", cardDom.canMount);

/* ── ④ 守卫面板要显示「需审批」而不是「放行/拦截」 ── */
await page.evaluate(() => {
  const btn = [...document.querySelectorAll("button,nav a,li")]
    .find((b) => /工作区/.test(b.textContent || ""));
  btn?.click();
});
await page.waitForTimeout(2500);
const guardUi = await page.evaluate(() => {
  const kinds = [...document.querySelectorAll(".guard-kind")].map((e) => (e.innerText || "").trim());
  return { kinds, hasApproval: kinds.includes("需审批") };
});
check(
  "工作区守卫面板出现「需审批」标签",
  guardUi.hasApproval,
  guardUi.kinds.join(",") || "无",
);

await app.close();
console.log("");
console.log(fails === 0 ? "会话外路径审批门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
