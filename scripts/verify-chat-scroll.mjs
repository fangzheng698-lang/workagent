/**
 * 对话页滚动门禁：切换页面回来必须停在**最新消息**位置。
 *
 * ## 守的缺陷
 *
 * App.tsx 用 `page === "对话" && <ChatPage/>` 条件渲染 → 切到别的页
 * 就卸载，切回来是全新实例（scrollTop=0）。而 rt.blocks 是外部状态、
 * 一直装着完整历史。不显式回底的话，用户看到的是最早几条消息，
 * 主观感受就是"对话回到开头了"（用户实测反馈）。
 *
 * ## 为什么用真实历史会话，不用注入 DOM
 *
 * 试过的错误做法：在组件挂载**之后**往 .conversation 里 append 节点。
 * 两个问题：
 *   1. 挂载 effect 早已跑完，它看不到后加的内容 → 测出来必然"停在顶部"，
 *      但这是测量方法错，不是产品错。
 *   2. `innerHTML = ""` 会更糟：直接删掉 React 管理的节点，后续渲染错位。
 *
 * 正确做法：用磁盘上**真实存在**的历史会话启动。这样 blocks 在首帧渲染时
 * 就在，和用户实际遇到的情形一致。
 *
 * ## 判据
 *
 * `distToBottom` = scrollHeight - scrollTop - clientHeight。
 * 不用"必须等于 0"：最后一条消息有下边距/占位，126px 左右是正常的。
 * 用"远小于总高"来判 —— 关键是它能区分"贴底"和"停在顶部"（后者 dist ≈ 总高）。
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

/** 找一个消息最多的真实会话（不依赖硬编码名字）。 */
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
  console.log("   需要 ~/CerebroWorkspace/<tenant>/_conversations/<conv>/.cerebro/sessions/*.jsonl");
  process.exit(0);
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
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: target.tenant,
    CEREBRO_CONVERSATION_ID: target.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    /** ⚠️ 用真实工作区（只读这个会话），不写到临时目录 —— 否则读不到历史 */
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

const measure = async (tag) => {
  const r = await page.evaluate(() => {
    const c = document.querySelector(".conversation");
    if (!c) return { exists: false };
    return {
      exists: true,
      top: Math.round(c.scrollTop),
      h: Math.round(c.scrollHeight),
      ch: Math.round(c.clientHeight),
      dist: Math.round(c.scrollHeight - c.scrollTop - c.clientHeight),
      blocks: c.querySelectorAll(":scope > *").length,
    };
  });
  console.log(`  ${tag}`, JSON.stringify(r));
  return r;
};

const initial = await measure("初始加载 ");
check(
  "真实会话渲染出可滚动内容",
  initial.exists && initial.blocks > 5 && initial.h > initial.ch * 2,
  `blocks=${initial.blocks} h=${initial.h} ch=${initial.ch}`,
);
check(
  "初始加载即在最新消息位置（不是顶部）",
  initial.exists && initial.dist < initial.h * 0.3,
  `dist=${initial.dist} / h=${initial.h}`,
);

/** 切到设置再回来 */
await page.locator('[data-nav="settings"]').click();
await page.waitForTimeout(900);
await page.locator('[data-nav="chat"]').click();
await page.waitForTimeout(3000);
const afterSettings = await measure("设置→对话");

check(
  "从设置页切回仍在最新消息位置",
  afterSettings.exists && afterSettings.dist < afterSettings.h * 0.3,
  `dist=${afterSettings.dist} / h=${afterSettings.h}`,
);

/** 切到会话树再回来（另一个页面，覆盖通用的重新挂载路径） */
await page.locator('[data-nav="tree"]').click();
await page.waitForTimeout(900);
await page.locator('[data-nav="chat"]').click();
await page.waitForTimeout(3000);
const afterTree = await measure("会话树→对话");

check(
  "从会话树切回仍在最新消息位置",
  afterTree.exists && afterTree.dist < afterTree.h * 0.3,
  `dist=${afterTree.dist} / h=${afterTree.h}`,
);

/** 用户手动上翻后，切页回来仍应回到最新（切页 = 重新进入，用户预期看最新） */
await page.evaluate(() => { document.querySelector(".conversation").scrollTop = 0; });
await page.waitForTimeout(400);
await page.locator('[data-nav="settings"]').click();
await page.waitForTimeout(800);
await page.locator('[data-nav="chat"]').click();
await page.waitForTimeout(3000);
const afterManualTop = await measure("上翻后切页");
check(
  "手动上翻后切页仍回到底部（重新进入语义）",
  afterManualTop.exists && afterManualTop.dist < afterManualTop.h * 0.3,
  `dist=${afterManualTop.dist} / h=${afterManualTop.h}`,
);

await app.close();
console.log(fails === 0 ? "\n对话滚动门禁通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
