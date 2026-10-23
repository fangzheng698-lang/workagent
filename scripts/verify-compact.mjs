/**
 * 压缩功能门禁：/compact 命令 + 上下文弹层按钮。
 *
 * ## 为什么要这个门禁
 *
 * 用户反馈"压缩功能好像不能用，/compact 命令也没有"。查下来是三件不同的事：
 *
 *   1. `AgentSession.compact()` **存在且能跑通**（SDK 有这个方法），
 *      失败是因为会话内容太少 —— SDK 抛
 *      "Nothing to compact (session too small)"。
 *   2. 这句**英文原文被直接塞进聊天区当错误块**。用户看到一行英文红字，
 *      既不知道发生了什么，也不知道该怎么办 —— 看起来就是"坏了"。
 *   3. `/` 前缀**只映射技能列表**，所以 `/compact` 敲下去什么都不发生。
 *
 * 所以门禁要守住的不是"压缩是否成功"（那取决于会话大小），
 * 而是**三件确定的事**：命令存在、结果说中文、失败不污染对话区。
 *
 * ## 判据
 *
 * 用真实窗口验 DOM，不验 IPC —— 这个 bug 恰恰是"IPC 通了、呈现错了"。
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

/**
 * 挑一个**有内容**的真实会话。
 *
 * 空会话里 `total === 0`，「立即压缩」按钮按设计是置灰的（没有东西可压），
 * 拿它去点必然点不动 —— 那测的是空会话，不是功能。
 */
function pickBusiest() {
  const root = path.join(os.homedir(), "CerebroWorkspace");
  const found = [];
  try {
    for (const tenant of fs.readdirSync(root)) {
      const convRoot = path.join(root, tenant, "_conversations");
      if (!fs.existsSync(convRoot)) continue;
      for (const conv of fs.readdirSync(convRoot)) {
        const tf = path.join(convRoot, conv, ".cerebro", "trace.jsonl");
        if (!fs.existsSync(tf)) continue;
        const lines = fs.readFileSync(tf, "utf-8").split("\n").filter(Boolean).length;
        if (lines > 0) found.push({ tenant, conv, lines });
      }
    }
  } catch { /* 无工作区 */ }
  found.sort((a, b) => b.lines - a.lines);
  return found[0] ?? null;
}

const t = pickBusiest();
if (t) console.log(`真实会话：${t.tenant}/${t.conv}（${t.lines} 条 trace）\n`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `cmp-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: t?.tenant ?? "tenant-east-gov",
    ...(t ? { CEREBRO_CONVERSATION_ID: t.conv } : {}),
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/* ── ① 输入 /com 必须出现内置命令候选 ── */
await page.locator(".composer-input").fill("/com").catch(() => {});
await page.waitForTimeout(800);
const suggest = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".suggest-row")];
  return rows.map((r) => (r.innerText || "").replace(/\n/g, " ").slice(0, 50));
});
check("输入 /com 弹出候选", suggest.length > 0, suggest[0] ?? "(无候选)");
check("候选中包含内置命令 compact", suggest.some((s) => /\bcompact\b/i.test(s)));

/* ── ② 选中执行：不能把 "/compact" 留在输入框里 ── */
/**
 * 用**点击候选行**而不是 Enter 确认。
 *
 * Enter 依赖弹层当前高亮到第几项，而高亮会被鼠标悬停改写 ——
 * 实测同一份代码在候选较多时，Enter 选中了第二项（一个技能名），
 * 导致测的是"键盘高亮"而不是"命令能不能执行"。点击第一行才是确定的。
 */
const rowClicked = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".suggest-row")];
  const target = rows.find((r) => /\bcompact\b/.test(r.innerText || ""));
  if (!target) return false;
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  return true;
});
check("候选行可点击", rowClicked);
await page.waitForTimeout(2500);
const afterRun = await page.evaluate(() => ({
  input: document.querySelector(".composer-input")?.value ?? "",
  toast: document.querySelector(".toast")?.innerText ?? "",
  /* 关键回归：对话区不能再出现英文错误块 */
  errorNotes: [...document.querySelectorAll(".error-note")].map((e) => (e.innerText || "").slice(0, 80)),
  conversationText: document.querySelector(".conversation")?.innerText ?? "",
}));
check("内置命令执行后输入框清空", afterRun.input.trim() === "", `input="${afterRun.input}"`);
check("有中文结果反馈（toast）", /[一-龥]/.test(afterRun.toast), `toast="${afterRun.toast}"`);
check(
  "失败信息不进对话区、且不是英文原文",
  !/Nothing to compact|too small/i.test(afterRun.conversationText),
  `errorNotes=${afterRun.errorNotes.length}`,
);

/* ── ③ 上下文弹层的按钮：有状态、有就地反馈 ── */
await page.evaluate(() => {
  document.querySelector(".ctx-chip")?.click();
});
await page.waitForTimeout(1500);
const beforeClick = await page.evaluate(() => {
  const pop = document.querySelector(".ctx-pop");
  if (!pop) return null;
  const btn = [...pop.querySelectorAll("button")].find((b) => /立即压缩/.test(b.textContent || ""));
  return { hasPopover: true, hasButton: !!btn, disabled: btn?.disabled ?? null };
});
check("ctx 弹层里有「立即压缩」按钮", beforeClick?.hasButton === true);

/**
 * 会话为空时按钮按设计置灰（没东西可压）—— 那是正确行为，不是失败。
 * 只在按钮可点时验证"点得动 + 有就地反馈"。
 */
if (beforeClick?.hasButton && beforeClick.disabled) {
  console.log("⏭️  本会话没有可压内容，按钮按设计置灰，跳过点击验证");
} else if (beforeClick?.hasButton) {
  await page.evaluate(() => {
    const pop = document.querySelector(".ctx-pop");
    const btn = [...pop.querySelectorAll("button")].find((b) => /立即压缩/.test(b.textContent || ""));
    btn?.click();
  });
  await page.waitForTimeout(3000);
  const afterClick = await page.evaluate(() => {
    const pop = document.querySelector(".ctx-pop");
    const msg = pop?.querySelector(".ctx-compact-msg");
    return {
      hasMsg: !!msg,
      msgText: (msg?.innerText || "").slice(0, 60),
      isChinese: /[一-龥]/.test(msg?.innerText || ""),
      notEnglish: !/Nothing to compact/i.test(msg?.innerText || ""),
    };
  });
  check("点压缩后就地显示结果", afterClick.hasMsg, `msg="${afterClick.msgText}"`);
  check("结果是中文（不是 SDK 英文原文）", afterClick.isChinese && afterClick.notEnglish);
}

await app.close();
console.log("");
console.log(fails === 0 ? "压缩功能门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
