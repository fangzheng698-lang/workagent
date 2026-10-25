/**
 * 对话结构 E2E —— 在真实 Chromium 里渲染**真实组件**，验对话结构。
 *
 * ## 为什么用挂载页而不是整个 App
 *
 * 跑整个 App 需要模拟 70+ 个桥接方法、完整 settings/snapshot 结构；
 * 缺任何一处都是挂载期 TypeError、整页白屏，报错会指向桥接字段，
 * 把真正的 UI 缺陷盖住（这个坑我踩了一轮）。
 *
 * `scripts/turn-harness.tsx` 只挂 `TurnView`（真实组件，非复制品），
 * 喂真实形状的 ChatBlock。所以这里验的是对话结构本身。
 *
 * ## 验什么
 *
 *   · 一轮恰好一个折叠体，答案是**在折叠体外面**
 *   · 折叠默认值（长轮次收起 / 短轮次展开 / 活跃轮次必展开）
 *   · 点击展开、收起，且状态稳定不自己弹回
 *   · 连续 edit 聚合成一组
 *   · notice / error 不被收进折叠体
 *   · showThinking=false 时已完成推理不渲染
 *
 * 运行：node scripts/e2e-turn.mjs
 */
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const OUT_DIR = path.resolve(".shot/turn-harness");
const ORIGIN = "http://cortex-turn.local";
const SHOTS = path.resolve(".shot");
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── 用 esbuild 打包挂载页（含 css，一次成 bundle）── */
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const bundle = path.join(OUT_DIR, "harness.js");
execFileSync(
  esbuildBin,
  [
    path.resolve("scripts/turn-harness.tsx"),
    "--bundle",
    "--format=esm",
    "--jsx=automatic",
    "--loader:.css=css",
    "--define:process.env.NODE_ENV=\"production\"",
    `--outfile=${bundle}`,
  ],
  { stdio: "inherit" },
);
const cssFile = bundle.replace(/\.js$/, ".css");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>turn harness</title>
${fs.existsSync(cssFile) ? '<link rel="stylesheet" href="./harness.css">' : ""}
</head><body><div id="root"></div>
<script type="module" src="./harness.js"></script>
</body></html>`;
fs.writeFileSync(path.join(OUT_DIR, "index.html"), HARNESS_HTML);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.on("pageerror", (e) => console.log("  ⚠️ pageerror:", e.message.split("\n")[0]));

await page.route("**/*", async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== ORIGIN) return route.abort();
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = path.join(OUT_DIR, rel);
  if (!file.startsWith(OUT_DIR) || !fs.existsSync(file)) {
    return route.fulfill({ status: 404, body: "" });
  }
  route.fulfill({
    status: 200,
    contentType: MIME[path.extname(file)] || "application/octet-stream",
    body: fs.readFileSync(file),
  });
});

/** 打开某个用例并等渲染稳定。 */
async function open(name) {
  await page.goto(`${ORIGIN}/index.html?case=${name}`, { waitUntil: "load" });
  await page.waitForSelector(".turn", { timeout: 8000 });
  await page.waitForTimeout(120);
}

/** 读一个 turn 的结构快照。 */
async function readTurn(index = 0) {
  return page.evaluate((idx) => {
    const turns = [...document.querySelectorAll(".turn")];
    const t = turns[idx];
    if (!t) return null;
    const procs = [...t.querySelectorAll(".turn-process")];
    const proc = procs[0];
    const body = proc?.querySelector(".turn-process-body");
    const head = proc?.querySelector(".turn-process-head");
    return {
      turnCount: turns.length,
      processCount: procs.length,
      hasProcess: Boolean(proc),
      open: proc?.classList.contains("open") ?? null,
      bodyHidden: body?.hasAttribute("hidden") ?? null,
      phaseClass: proc ? [...proc.classList].filter((c) =>
        ["running", "completed", "failed", "stopped"].includes(c)) : [],
      headText: head?.textContent?.replace(/\s+/g, " ").trim() ?? "",
      answerText: t.querySelector(".message.assistant")?.textContent?.trim() ?? "",
      bodyText: body?.textContent ?? "",
      toolRows: body ? body.querySelectorAll(".tool-line").length : 0,
      editGroups: body ? body.querySelectorAll(".edit-group").length : 0,
      thinkingRows: body ? body.querySelectorAll(".process-block").length : 0,
      noticeOutside: Boolean(t.querySelector(".compaction-note")),
    };
  }, index);
}

/* ══════════ ① 长轮次：默认收起，答案在外 ══════════ */
await open("long-turn");
const long = await readTurn();

check("渲染出 1 个 turn", long.turnCount === 1, `count=${long.turnCount}`);
check("★ 一轮恰好一个过程折叠体", long.processCount === 1, `count=${long.processCount}`);
check("★ 答案在折叠体外面",
  /safe-delete/.test(long.answerText) && !/找到原因了/.test(long.bodyText),
  `answerInBody=${/找到原因了/.test(long.bodyText)}`);
check("长轮次（>4 步）默认收起", long.open === false, `open=${long.open}`);
check("收起时 body 真正 hidden", long.bodyHidden === true);
check("状态判定为 completed", long.phaseClass.includes("completed"), long.phaseClass.join(","));
check("header 带状态文案", /已完成/.test(long.headText), long.headText);
check("header 带工具数", /个工具/.test(long.headText), long.headText);
check("连续两次 edit 聚合成 1 组", long.editGroups === 1, `groups=${long.editGroups}`);

await page.screenshot({ path: path.join(SHOTS, "turn-01-collapsed.png") });

/* ── 展开 ── */
await page.locator(".turn-process-head").first().click();
await page.waitForTimeout(200);
const opened = await readTurn();
check("点击 header 能展开", opened.open === true && opened.bodyHidden === false);
check("展开后可见工具行", opened.toolRows >= 4, `rows=${opened.toolRows}`);
check("展开后可见思考行", opened.thinkingRows >= 1, `rows=${opened.thinkingRows}`);
await page.screenshot({ path: path.join(SHOTS, "turn-02-expanded.png") });

/* ── 收起，且稳定（不自己弹回 = 旧 touched bug 的回归点）── */
await page.locator(".turn-process-head").first().click();
await page.waitForTimeout(200);
const reclosed = await readTurn();
check("再点一次能收起", reclosed.open === false);
await page.waitForTimeout(300);
const stillClosed = await readTurn();
check("★ 收起后状态稳定（不自动弹回）", stillClosed.open === false, `open=${stillClosed.open}`);

/* ══════════ ② 短轮次：默认展开 ══════════ */
await open("short-turn");
const short = await readTurn();
check("短轮次（≤4 步）默认展开", short.open === true, `open=${short.open}`);
check("短轮次答案仍在外", /三个文件/.test(short.answerText));

/* ══════════ ③ 纯工具轮次：失败可见 ══════════ */
await open("tool-only");
const toolOnly = await readTurn();
check("纯工具轮次不造答案", toolOnly.answerText === "", `answer="${toolOnly.answerText}"`);
check("★ 失败轮次的折叠体仍然存在（失败不能被藏）", toolOnly.hasProcess === true);
check("失败轮次状态判定 failed", toolOnly.phaseClass.includes("failed"), toolOnly.phaseClass.join(","));

/* ══════════ ④ 被拦截但有答案 ══════════ */
await open("failed-with-answer");
const blocked = await readTurn();
/**
 * 这里的语义是刻意的：**工具被拦截但有答案 → 整轮不算失败**。
 *
 * 拦截是隔离机制在正常工作，模型据此换方案并给出结论，用户拿到了回答。
 * 把这种轮次标成"失败"会惩罚正确处理 —— 真失败的唯一判据是"没答案"。
 */
check("★ 被拦截但给出答案 → 整轮算 completed（不算失败）",
  blocked.phaseClass.includes("completed"), blocked.phaseClass.join(","));
check("★ 失败/拦截时答案依然渲染在外面", /被路径守卫拦下/.test(blocked.answerText));
check("拦截的工具行仍在过程里（可展开查看理由）", blocked.hasProcess === true);

/* ══════════ ⑤ notice 不进折叠体 ══════════ */
await open("with-notice");
const noticed = await readTurn();
check("★ notice 留在折叠体外面", noticed.noticeOutside === true);
check("notice 文本不在折叠体内", !/多 Agent 协作完成/.test(noticed.bodyText));

/* ══════════ ⑥ 两轮：边界与状态隔离 ══════════ */
await open("two-turns");
const t0 = await readTurn(0);
const t1 = await readTurn(1);
check("两轮渲染成 2 个 turn", t0.turnCount === 2, `count=${t0.turnCount}`);
check("第 1 轮（5 步）默认收起", t0.open === false, `open=${t0.open}`);
check("第 2 轮（2 步）默认展开", t1.open === true, `open=${t1.open}`);
check("每轮各有自己的答案", /第一个回答/.test(t0.answerText) && /第二个回答/.test(t1.answerText));

await page.locator(".turn").nth(1).locator(".turn-process-head").click();
await page.waitForTimeout(200);
const after = { t0: await readTurn(0), t1: await readTurn(1) };
check("★ 手动收起第 2 轮不影响第 1 轮", after.t0.open === false && after.t1.open === false,
  `t0=${after.t0.open} t1=${after.t1.open}`);

await page.screenshot({ path: path.join(SHOTS, "turn-03-two-turns.png") });

/* ══════════ ⑦ showThinking 关掉 ══════════ */
await open("thinking-off");
const noThink = await readTurn();
check("showThinking=false 时不渲染已完成的推理行", noThink.thinkingRows === 0,
  `rows=${noThink.thinkingRows}`);
check("但折叠体仍在（工具过程还是要能看）", noThink.hasProcess === true);
check("答案正常渲染", /答案/.test(noThink.answerText));

/* ══════════ ⑧ 无障碍 ══════════ */
const a11y = await page.evaluate(() => {
  const head = document.querySelector(".turn-process-head");
  return {
    hasAriaExpanded: head?.hasAttribute("aria-expanded"),
    isButton: head?.tagName === "BUTTON",
    logRole: document.querySelector(".conversation")?.getAttribute("role"),
  };
});
check("折叠头是 button 且有 aria-expanded", a11y.isButton === true && a11y.hasAriaExpanded === true);
check("会话容器 role=log", a11y.logRole === "log");

await browser.close();

console.log(fails === 0 ? "\n对话结构 E2E 通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
