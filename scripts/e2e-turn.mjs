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
 *   · 常规轮次恰好一个折叠体，答案是**在折叠体外面**
 *   · 答案之后又产生过程时，多出的折叠体必须画在答案**下方**（时序不倒置）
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
    /**
     * `TurnView` 的身份行引入了猫动图（src/assets/cortex-cat.gif）。
     * 门禁打包的是挂载页而不是 vite，esbuild 默认不认 .png/.gif —— 不加这条
     * 会在打包阶段直接报 "No loader is configured for .png/.gif"，整个门禁
     * 连页面都渲染不出来。用 dataurl 内联，不产生额外文件。
     */
    "--loader:.png=dataurl",
    "--loader:.gif=dataurl",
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
async function open(name, extra = "") {
  await page.goto(`${ORIGIN}/index.html?case=${name}${extra}`, { waitUntil: "load" });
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

/* ══════════ ⑧ 消息级操作栏 ══════════ */

/** 不传 actions 时不渲染任何按钮 —— 这是契约，不是偶然。 */
await open("long-turn");
const noBar = await page.evaluate(() => ({
  bars: document.querySelectorAll(".msg-actions").length,
}));
check("不传 actions 时不渲染操作栏", noBar.bars === 0, `bars=${noBar.bars}`);

await open("long-turn", "&actions=1");
const bar = await page.evaluate(() => {
  const acts = [...document.querySelectorAll(".msg-actions .msg-act")];
  return {
    count: acts.length,
    labels: acts.map((a) => a.textContent?.trim() ?? ""),
    disabled: acts.map((a) => a.hasAttribute("disabled")),
    titles: acts.map((a) => a.getAttribute("title") ?? ""),
  };
});
check("传了 actions 就有三个操作", bar.count === 3, `count=${bar.count}`);
check("操作是 复制/重新生成/分支", bar.labels.join(",").includes("复制") && bar.labels.join(",").includes("重新生成") && bar.labels.join(",").includes("分支"), bar.labels.join("|"));
/** 单轮用例：最后一轮，按 design 分支应被禁用（没有后续轮次可分叉）。 */
check("★ 最后一轮禁用分支（等价于重新生成，没有分叉价值）", bar.disabled[2] === true);
check("被禁用的按钮带原因说明（不静默禁用）", /最后一轮/.test(bar.titles[2]), bar.titles[2]);
check("最后一轮允许重新生成", bar.disabled[1] === false);

/* 点复制 → 回调被触发并出现"已复制" */
await page.locator(".msg-actions .msg-act").first().click();
await page.waitForTimeout(200);
const copied = await page.evaluate(() => ({
  label: document.querySelector(".msg-actions .msg-act")?.textContent?.trim() ?? "",
  acted: (window).__acted ?? [],
}));
check("点复制会回调且反馈可见", /已复制/.test(copied.label) && copied.acted.some((a) => a.startsWith("copy:")),
  `label=${copied.label} acted=${JSON.stringify(copied.acted)}`);

/* 两轮用例：第 1 轮（中间轮）分支应可用，第 2 轮禁用 */
await open("two-turns", "&actions=1");
const twoBar = await page.evaluate(() => {
  const turns = [...document.querySelectorAll(".turn")];
  return turns.map((t) => {
    const acts = [...t.querySelectorAll(".msg-actions .msg-act")];
    return { count: acts.length, branchDisabled: acts[2]?.hasAttribute("disabled") ?? null };
  });
});
check("两轮都有操作栏", twoBar.length === 2 && twoBar.every((b) => b.count === 3), JSON.stringify(twoBar));
check("★ 中间轮（第 1 轮）分支可用", twoBar[0].branchDisabled === false, JSON.stringify(twoBar[0]));
check("★ 最后一轮（第 2 轮）分支禁用", twoBar[1].branchDisabled === true, JSON.stringify(twoBar[1]));

/* 点第 1 轮的分支 → 上报 entryId */
await page.locator(".turn").first().locator(".msg-act", { hasText: "分支" }).click();
await page.waitForTimeout(200);
const branched = await page.evaluate(() => (window).__acted ?? []);
check("分支会带上真实 entryId 回调", branched.some((a) => a.startsWith("branch:u1:entry-u1")),
  JSON.stringify(branched));

/* 只有工具、没有答案的轮次：不该渲染操作栏（没有可复制的答复） */
await open("tool-only", "&actions=1");
const noAnswerBar = await page.evaluate(() => document.querySelectorAll(".msg-actions").length);
check("★ 没有答案的轮次不渲染操作栏", noAnswerBar === 0, `bars=${noAnswerBar}`);

/* ══════════ ⑨ 展示密度三档 ══════════ */

async function openAndReadDensity(query) {
  await open("long-turn", query);
  /**
   * 展开折叠体。用 `getAttribute("aria-expanded")` 判断当前状态再决定是否点击 ——
   * 盲目 click 在"本来就展开"时会把它收起，后续读到的是 hidden 的 body，
   * 断言会读到 0 个元素（假失败）。`long-turn` 有 5 步，默认收起，
   * 但密度档位不同时步数计算可能变化，所以按状态判断更稳。
   */
  const head = page.locator(".turn-process-head").first();
  if ((await head.getAttribute("aria-expanded")) === "false") {
    await head.click();
    await page.waitForTimeout(180);
  }
  return page.evaluate(() => {
    const body = document.querySelector(".turn-process-body");
    if (!body) return null;
    const runs = body.querySelectorAll(".tp-row-run");
    const groups = body.querySelectorAll(".edit-group");
    const rows = body.querySelectorAll(".tp-row");
    return {
      rows: rows.length,
      detachedRuns: runs.length,
      editGroups: groups.length,
    };
  });
}

const dFull = await openAndReadDensity("&density=fully-folded");
check("全折叠：命令不提出来", dFull.detachedRuns === 0, `runs=${dFull.detachedRuns}`);
check("全折叠：edit 仍然聚合", dFull.editGroups >= 1, `groups=${dFull.editGroups}`);

const dCmd = await openAndReadDensity("&density=command-first");
check("★ 命令优先：bash 被提到外层单独成行", dCmd.detachedRuns === 1, `runs=${dCmd.detachedRuns}`);
check("命令优先：其余 edit 仍聚合", dCmd.editGroups >= 1, `groups=${dCmd.editGroups}`);

const dFlat = await openAndReadDensity("&density=flat");
check("★ 平铺：不做任何 edit 聚合", dFlat.editGroups === 0, `groups=${dFlat.editGroups}`);
check("平铺：命令也不提出来（全是单块）", dFlat.detachedRuns === 0, `runs=${dFlat.detachedRuns}`);
check("平铺：行数等于过程块数", dFlat.rows >= 6, `rows=${dFlat.rows}`);

/* 脏值不应让页面崩掉，而是回退到默认 */
const dDirty = await openAndReadDensity("&density=nonsense");
check("★ 脏密度值回退到默认，页面不崩", dDirty !== null && dDirty.editGroups >= 1,
  JSON.stringify(dDirty));

/* ══════════ ⑨ 压缩分界线 ══════════ */

await open("with-compaction");
const cp = await page.evaluate(() => {
  const turns = [...document.querySelectorAll(".turn")];
  const divs = [...document.querySelectorAll(".compaction-divider")];
  const d = divs[0];
  return {
    turnCount: turns.length,
    dividerCount: divs.length,
    title: d?.querySelector(".cp-title")?.textContent?.trim() ?? "",
    detail: d?.querySelector(".cp-detail")?.textContent?.trim() ?? "",
    running: d?.classList.contains("running") ?? null,
    hasSeparatorRole: d?.getAttribute("role") ?? null,
    /** ★ 分界线不能在任何一个 turn 内部 */
    insideAnyTurn: turns.some((t) => t.querySelector(".compaction-divider")),
  };
});
check("压缩块渲染成独立分隔行", cp.dividerCount === 1, `count=${cp.dividerCount}`);
check("★ 分界线不在任何 turn 内部（折叠也吃不掉它）", cp.insideAnyTurn === false);
check("分界标题写明「以上内容」", /以上内容/.test(cp.title), cp.title);
check("分界显示 token 变化", /8000/.test(cp.detail) && /2000/.test(cp.detail), cp.detail);
check("分界的 role=separator（语义上是分隔，不是消息）", cp.hasSeparatorRole === "separator");
check("完成态的压缩块不是 running 样式", cp.running === false);

await open("compaction-running");
const cpRun = await page.evaluate(() => {
  const d = document.querySelector(".compaction-divider");
  return { running: d?.classList.contains("running") ?? null };
});
check("★ 压缩进行中标记为 running（不画分界）", cpRun.running === true);

/* ══════════ ⑩ 改动视图（diff） ══════════ */

await open("with-diff");
/* 展开工具行 —— diff 在详情里 */
await page.locator(".tool-line-head").first().click();
await page.waitForTimeout(160);

const dv = await page.evaluate(() => {
  const head = document.querySelector(".diff-head");
  const body = document.querySelector(".diff-body");
  return {
    hasHead: Boolean(head),
    headText: head?.textContent ?? "",
    /* 默认收起：先确认收起态 */
    bodyVisibleBeforeClick: Boolean(body),
    ariaExpanded: head?.getAttribute("aria-expanded") ?? null,
  };
});
check("★ edit 的 diff 有独立入口（不再只有 +N −M）", dv.hasHead === true);
check("折叠态显示文件名与增删数", /app\.ts/.test(dv.headText) && /\+2/.test(dv.headText) && /−1/.test(dv.headText), dv.headText);
check("diff 默认收起（不顶走后续内容）", dv.bodyVisibleBeforeClick === false);
check("diff 头部 aria-expanded=false", dv.ariaExpanded === "false");

/* 展开后读真实的增删行 */
await page.locator(".diff-head").click();
await page.waitForTimeout(160);
const dvOpen = await page.evaluate(() => {
  const adds = [...document.querySelectorAll(".dv-line.add")];
  const dels = [...document.querySelectorAll(".dv-line.del")];
  return {
    addCount: adds.length,
    delCount: dels.length,
    addTexts: adds.map((n) => n.querySelector(".dv-text")?.textContent ?? ""),
    delTexts: dels.map((n) => n.querySelector(".dv-text")?.textContent ?? ""),
    hasTrunc: Boolean(document.querySelector(".dv-trunc")),
    /* 头部噪声不该出现在渲染结果里 */
    bodyText: document.querySelector(".diff-body")?.textContent ?? "",
  };
});
check("★ 新增行渲染出来", dvOpen.addCount === 2, `adds=${dvOpen.addCount}`);
check("★ 删除行渲染出来", dvOpen.delCount === 1, `dels=${dvOpen.delCount}`);
check("增删行内容正确", dvOpen.addTexts.join("|").includes("const a = 2") && dvOpen.delTexts.join("|").includes("const a = 1"),
  `${dvOpen.addTexts}|${dvOpen.delTexts}`);
check("★ diff --git / index / --- / +++ 头部噪声不渲染", !/diff --git|index 3f2a/.test(dvOpen.bodyText));
check("未裁剪时不显示「还有 N 行」", dvOpen.hasTrunc === false);

/* 裁剪态：必须如实告知 */
await open("diff-truncated");
await page.locator(".tool-line-head").first().click();
await page.waitForTimeout(160);
await page.locator(".diff-head").click();
await page.waitForTimeout(160);
const dvTrunc = await page.evaluate(() => {
  const t = document.querySelector(".dv-trunc");
  return { exists: Boolean(t), text: t?.textContent ?? "" };
});
check("★ 裁剪时必须如实说「还有 N 行未显示」", dvTrunc.exists === true && /还有 \d+ 行/.test(dvTrunc.text), dvTrunc.text);

/* ══════════ ⑪ 无障碍 ══════════ */
/**
 * 无障碍检查要在**有折叠体**的用例上做。
 *
 * 之前这里沿用了上一个用例的页面状态，而那个用例（压缩进行中）没有
 * 折叠体，于是断言读不到 header、误报失败 —— 这是测试自身的顺序依赖
 * 缺陷，不是实现问题。
 */
await open("long-turn");
const a11y = await page.evaluate(() => {
  const head = document.querySelector(".turn-process-head");
  return {
    hasAriaExpanded: head?.hasAttribute("aria-expanded"),
    isButton: head?.tagName === "BUTTON",
    hasAriaControls: head?.hasAttribute("aria-controls"),
    logRole: document.querySelector(".conversation")?.getAttribute("role"),
  };
});
check("折叠头是 button 且有 aria-expanded", a11y.isButton === true && a11y.hasAriaExpanded === true);
check("折叠头用 aria-controls 指向内容区", a11y.hasAriaControls === true);
check("会话容器 role=log", a11y.logRole === "log");

/* ══════════ ⑫ 答案之后的过程：位置与状态（时间倒置回归） ══════════ */
/**
 * 这是「结论在下、正在执行在上」那张截图的真实形态：模型先说计划，
 * 再发起命令。旧分组把命令塞进答案上方的 `body`，看起来像结果先于原因。
 * 这里验的是 DOM 里的**真实先后顺序**，不是纯函数的中间态。
 */
await open("answer-then-tool");
const later = await page.evaluate(() => {
  const t = document.querySelector(".turn");
  const answer = t?.querySelector(".message.assistant");
  const late = t?.querySelector('[data-trailing="1"]');
  const F = Node.DOCUMENT_POSITION_FOLLOWING;
  return {
    processCount: t?.querySelectorAll(".turn-process").length ?? 0,
    hasAnswer: Boolean(answer),
    hasTrailing: Boolean(late),
    answerBeforeTrailing: Boolean(answer && late && (answer.compareDocumentPosition(late) & F)),
    trailingText: late?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    trailingBodyText: late?.querySelector(".turn-process-body")?.textContent ?? "",
    open: late?.classList.contains("open") ?? null,
    phase: late
      ? [...late.classList].filter((c) => ["running", "completed", "failed", "stopped"].includes(c))
      : [],
  };
});
check("★ 答案之后的工具独占一个过程段（不塞回答案上方）",
  later.hasTrailing && later.processCount === 1, `count=${later.processCount}`);
check("★ 后续段画在答案下方（真实时序，不再倒置）",
  later.hasAnswer && later.answerBeforeTrailing, `answerBeforeTrailing=${later.answerBeforeTrailing}`);
check("★ 后续段默认展开，且工具仍显示「正在执行」",
  later.open === true && /正在执行/.test(later.trailingBodyText),
  `open=${later.open} body=${later.trailingBodyText.slice(0, 80)}`);
check("后续段状态是 running，不是已完成", later.phase.includes("running"), later.phase.join(","));
check("后续段 header 说清这是后续动作", /后续正在执行/.test(later.trailingText), later.trailingText);

await open("answer-between-tools");
const both = await page.evaluate(() => {
  const t = document.querySelector(".turn");
  const procs = [...(t?.querySelectorAll(".turn-process") ?? [])];
  const answer = t?.querySelector(".message.assistant");
  const F = Node.DOCUMENT_POSITION_FOLLOWING;
  return {
    count: procs.length,
    before: Boolean(procs[0] && answer && (procs[0].compareDocumentPosition(answer) & F)),
    after: Boolean(procs[1] && answer && (answer.compareDocumentPosition(procs[1]) & F)),
    firstText: procs[0]?.textContent ?? "",
    secondText: procs[1]?.textContent ?? "",
    open: procs.map((p) => p.classList.contains("open")),
  };
});
check("★ 答案前后各一个折叠体，答案夹在中间",
  both.count === 2 && both.before && both.after,
  `count=${both.count} before=${both.before} after=${both.after}`);
check("★ 两段的工具没串位（前段读配置、后段跑构建）",
  /package.json/.test(both.firstText) && /npm run build/.test(both.secondText));

/** 两段必须各有各的折叠状态：共用一个 disclosure key 会互相掰开/关掉。 */
await page.locator('[data-trailing="1"] .turn-process-head').click();
const afterToggle = await page.evaluate(() =>
  [...document.querySelectorAll(".turn-process")].map((p) => p.classList.contains("open")));
check("★ 折叠后续段不影响主过程段（独立折叠状态）",
  afterToggle[0] === both.open[0] && afterToggle[1] !== both.open[1],
  `before=${both.open.join(",")} after=${afterToggle.join(",")}`);

await browser.close();

console.log(fails === 0 ? "\n对话结构 E2E 通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
