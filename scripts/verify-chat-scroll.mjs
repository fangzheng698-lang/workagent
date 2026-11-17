/**
 * 对话滚动门禁：切换功能后必须停在**最新消息**位置。
 *
 * ## 判据为什么是"最后一条是否可见"而不是 scrollTop 数值
 *
 * 本项目的 `.conversation` 同时是 flex 列容器和滚动容器。
 * 这种组合下 `scrollHeight - scrollTop - clientHeight`（dist）会骗人：
 *
 *   实测 dist=126 看着"接近底部"，但最后一条消息 bottom=860、
 *   容器 bottom=748 —— **最后一条被挤出视口 112px**，用户看到的就是
 *   "没到最新消息"。
 *
 * 所以判据必须是几何的：lastEl.bottom 与 container.bottom 的差值。
 * 差值 ≈ 0 才算真的贴底。
 *
 * ## 为什么用真实历史会话，不用注入 DOM
 *
 * 试过的错误做法：组件挂载**之后**再往 .conversation append 节点。
 * 挂载 effect 早已跑完，看不到后加的内容 —— 必然误报"停在顶部"，
 * 而且 `innerHTML=""` 会删掉 React 管理的节点、后续渲染错位。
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

/** 自动挑消息最多的真实会话，不硬编码名字。 */
function pickBusiestConversation() {
  const root = path.join(os.homedir(), "CerebroWorkspace");
  const found = [];
  try {
    for (const tenant of fs.readdirSync(root)) {
      const convRoot = path.join(root, tenant, "_conversations");
      if (!fs.existsSync(convRoot)) continue;
      for (const conv of fs.readdirSync(convRoot)) {
        const sessDir = path.join(convRoot, conv, ".cerebro", "sessions");
        if (!fs.existsSync(sessDir)) continue;
        let lines = 0;
        for (const f of fs.readdirSync(sessDir)) {
          if (!f.endsWith(".jsonl")) continue;
          try { lines += fs.readFileSync(path.join(sessDir, f), "utf-8").split("\n").length; } catch {}
        }
        if (lines > 0) found.push({ tenant, conv, lines });
      }
    }
  } catch { /* 没有工作区就跳过 */ }
  found.sort((a, b) => b.lines - a.lines);
  return found[0] ?? null;
}

const target = pickBusiestConversation();
if (!target) {
  console.log("⚠️ 没找到有历史的真实会话，跳过滚动门禁（不伪造数据）");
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
console.log(`使用真实会话：${target.tenant}/${target.conv}（${target.lines} 行记录）\n`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `scroll-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
    /* view=1：切回对话页只看滚动位置，不触发「新建任务」的新开会话 */
    "--view=1",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: target.tenant,
    CEREBRO_CONVERSATION_ID: target.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    /** ⚠️ 必须用真实工作区，否则读不到历史 */
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
/** 等首屏异步渲染（Markdown / 高亮 / 字体）稳定下来再量 */
await page.waitForTimeout(12000);

const measure = async (tag) => {
  const r = await page.evaluate(() => {
    const c = document.querySelector(".conversation");
    if (!c) return { none: true };
    const kids = [...c.children];
    const last = kids[kids.length - 1];
    const cr = c.getBoundingClientRect();
    const lr = last.getBoundingClientRect();
    return {
      blocks: kids.length,
      /** 最后一条底边 - 容器底边：0 表示精确贴底，正值=被挤出视口下方 */
      delta: Math.round(lr.bottom - cr.bottom),
      inView: lr.top >= cr.top - 1 && lr.bottom <= cr.bottom + 1,
      dist: Math.round(c.scrollHeight - c.scrollTop - c.clientHeight),
    };
  });
  console.log(`  ${tag}`, JSON.stringify(r));
  return r;
};

const initial = await measure("初始      ");
/**
 * ⚠️ 判据不能是"blocks 数量多"。
 *
 * 这里踩过：原来写 `initial.blocks > 5`，但 `.conversation` 的子节点是
 * **turn**（一问一答算一个），不是消息条数。实测那个"最忙会话"有 248 条
 * 历史消息，却只有 3 个 turn —— 断言永远红，看起来像渲染坏了。
 *
 * 真正的意图是"历史回填成功了"，所以判据分两层：
 *   1. 主进程确实有历史（历史没丢）
 *   2. DOM 里确实渲染出了 turn（回填到了界面）
 */
const histCount = await page.evaluate(async () => {
  const h = await window.cerebro?.history?.();
  return Array.isArray(h) ? h.length : 0;
});
check("主进程持有历史记录", histCount > 0, `${histCount} 条`);
check("真实会话渲染出内容", initial.blocks > 0, `blocks=${initial.blocks}（turn 数，非消息数）`);
check(
  "初始加载后最后一条可见（异步渲染完成后）",
  !initial.none && initial.inView,
  `delta=${initial.delta} inView=${initial.inView}`,
);

/** 依次切到每一个功能页再切回对话 —— 这是用户实际操作路径 */
/*
 * 设置不再占主区，点它不会把对话页卸掉。
 * 滚动回归只测仍会换页的功能页。
 */
const NAVS = [
  ["experts", "专家·工具·技能"],
  ["schedules", "定时任务"],
];

for (const [id, label] of NAVS) {
  await page.locator(`[data-nav="${id}"]`).click();
  await page.waitForTimeout(700);
  await page.locator('[data-nav="chat"]').click();
  await page.waitForTimeout(2500);

  const r = await measure(`${label}→对话`);
  check(
    `从「${label}」切回：最后一条消息可见`,
    !r.none && r.inView,
    `delta=${r.delta}`,
  );
}

/** 用户手动上翻后再切页：重新进入应当回到最新（符合"重新打开会话"预期） */
await page.evaluate(() => { document.querySelector(".conversation").scrollTop = 0; });
await page.waitForTimeout(500);
await page.locator('[data-nav="experts"]').click();
await page.waitForTimeout(800);
await page.locator('[data-nav="chat"]').click();
await page.waitForTimeout(2500);
const afterManual = await measure("上翻后切页");
check(
  "手动上翻后切页仍回到最新消息",
  !afterManual.none && afterManual.inView,
  `delta=${afterManual.delta}`,
);

await app.close();
console.log("");
console.log(fails === 0 ? "对话滚动门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
