/**
 * 专项 E2E：验证 personal 模式下侧栏会话列表真的能列出会话。
 *
 * 不碰用户真实工作区：用临时工作区预置两个会话目录，再启动真实 Electron，
 * 走真实 IPC `cerebro:conversations`，断言列表非空且条目齐全。
 *
 * 失败即说明 listConversations 的 personal 分支仍然读不到会话。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const ROOT = "/Users/qz/Desktop/cortex";
const ELECTRON_BIN = path.resolve(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `convlist-${Date.now()}`;
const UD = path.join(os.tmpdir(), `cortex-convlist-ud-${RUN_ID}`);
const WS = path.join(os.tmpdir(), `cortex-convlist-ws-${RUN_ID}`);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/**
 * 造一个最小但**格式与真实会话一致**的会话目录。
 *
 * 真实格式（从 ~/CerebroWorkspace 实际会话取样）：
 *   {"type":"message","id":..,"timestamp":..,"message":{"role":"user",
 *    "content":[{"type":"text","text":"..."}],"timestamp":..}}
 * 之前用 `{type:"message",role:"user",content:"..."}` 平铺写法，
 * title 解析器读不到，导致"标题全空"的假失败。
 */
function seedConv(root, id, userText, sessionFile) {
  const dir = path.join(root, id);
  const sdir = path.join(dir, ".cerebro", "sessions");
  fs.mkdirSync(sdir, { recursive: true });
  const now = Date.now();
  const lines = [
    { type: "session", version: 3, id: `seed-${id}`, timestamp: new Date(now).toISOString(), cwd: dir },
    {
      type: "message", id: "m1", parentId: null, timestamp: new Date(now).toISOString(),
      message: { role: "user", content: [{ type: "text", text: userText }], timestamp: now },
    },
    {
      type: "message", id: "m2", parentId: "m1", timestamp: new Date(now).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "好的" }], timestamp: now },
    },
  ];
  /*
   * session 文件名必须能区分不同对话 —— 去重判据正是"同名 session 文件
   * 才算同一会话"。给两条不同对话用同一个文件名会被正确判成同一会话，
   * 于是只留一条，看起来像 bug 其实是测试数据错了。
   */
  const fname = sessionFile ?? `2026-11-09T00-00-00-000Z_seed-${id}.jsonl`;
  fs.writeFileSync(path.join(sdir, fname), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, ".cerebro", "trace.jsonl"), JSON.stringify({ t: now, kind: "seed" }) + "\n");
  return dir;
}

// ① personal 新落点：{ws}/local/_conversations
// ② 迁移前旧落点：{ws}/tenant-east-gov/_conversations
const localRoot = path.join(WS, "local", "_conversations");
const legacyRoot = path.join(WS, "tenant-east-gov", "_conversations");
fs.mkdirSync(localRoot, { recursive: true });
fs.mkdirSync(legacyRoot, { recursive: true });
seedConv(localRoot, "task-1794230000001", "新落点的会话甲");
seedConv(localRoot, "task-1794230000002", "新落点的会话乙");
seedConv(legacyRoot, "task-1793000000001", "旧落点的历史会话");
// 同一 id、不同 session 文件 = 两条不同对话，必须都保留
// （真实案例：task-1794213100647 在 local/ 是 13-21-34、在旧租户是 08-31-41）
seedConv(localRoot, "task-1794213100647", "撞 id 的对话 L", "2026-11-09T13-21-34-000Z_dupL.jsonl");
seedConv(legacyRoot, "task-1794213100647", "撞 id 的对话 G", "2026-11-09T08-31-41-000Z_dupG.jsonl");
// 干扰项：其它租户下的测试残留，不该被带进来
seedConv(path.join(WS, "probe-junk", "_conversations"), "c1", "残留");
fs.mkdirSync(UD, { recursive: true });
fs.writeFileSync(path.join(UD, "cerebro-settings.json"), JSON.stringify({ tenantId: "", conversationAgents: {} }, null, 2));

console.log(`工作区: ${WS}`);
console.log(`userData: ${UD}\n`);

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  /**
   * 与 electron-e2e.mjs 同一套启动参数。缺了这几个，低资源下 GPU 进程
   * 连崩会让窗口永远出不来，表现为 firstWindow 超时（实测 240s 零进展）。
   */
  args: [
    ROOT,
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    /*
     * 无人值守自动建账户（ADR-0016）：本门禁预置会话目录后直接断言侧栏，
     * 不可能走登录 UI。不设这个变量会停在登录门，得到「列表为空」的假红。
     * 真实用户不需要它 —— 他们看到的是认领/建号页。
     */
    CEREBRO_AUTO_ACCOUNT: "1",
    /*
     * 无人值守自动建账户（ADR-0016）：本门禁预置会话目录后直接断言侧栏，
     * 不可能走登录 UI。不设这个变量会停在登录门，得到「列表为空」的假红。
     * 真实用户不需要它 —— 他们看到的是认领/建号页。
     */
    CEREBRO_AUTO_ACCOUNT: "1",
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_USER_DATA: UD,
    CEREBRO_DEV_SERVER: "",
  },
  timeout: 90_000,
});

try {
  const win = await app.firstWindow({ timeout: 90_000 });
  await win.waitForLoadState("domcontentloaded");

  /* 等 preload 桥接就绪（对象名是 window.cerebro，见 preload.ts 的 exposeInMainWorld） */
  await win.waitForFunction(() => !!window.cerebro, null, { timeout: 60_000 }).catch(() => {});
  const hasBridge = await win.evaluate(() => !!window.cerebro);
  check("preload 桥接已注入", hasBridge);
  if (!hasBridge) {
    console.log("  页面键:", await win.evaluate(() => Object.keys(window).filter((k) => /cerebr|cortex/i.test(k)).join(",") || "(无)"));
    console.log("  url:", win.url());
  }

  if (hasBridge) {
    /* 等 runtime 启动：conversations 能返回即视为就绪 */
    let list = [];
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        list = await win.evaluate(() => window.cerebro.conversations());
        if (Array.isArray(list) && list.length > 0) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 1500));
    }

    const ids = list.map((c) => c.id);
    console.log("\n实际返回：", ids.join(", ") || "(空)");
    console.log("");

    check("★ personal 模式能列出会话（不是空数组）", list.length > 0, `共 ${list.length} 条`);
    check("★ 新落点 local/ 的会话可见", ids.includes("task-1794230000001") && ids.includes("task-1794230000002"));
    check("★ 旧落点历史会话可见（迁移不丢）", ids.includes("task-1793000000001"));
    check("★ 撞 id 的两条不同对话都保留", ids.filter((i) => i === "task-1794213100647").length === 2,
      `出现 ${ids.filter((i) => i === "task-1794213100647").length} 次`);
    /* 5 条种子 + 运行时启动自建的 1 个空会话；重点是 junk 租户的 c1 没被带进来 */
    check("★ 其它租户的测试残留未混入", !ids.includes("c1") && list.length === 6,
      `共 ${list.length} 条（期望 6 = 5 种子 + 1 运行时自建）`);
    /*
     * 只断言"有内容的会话都有标题"。运行时启动时会自建一个空会话
     * （本次是 task-<启动时刻>），它没有用户消息、标题理应为空，
     * 拿它当失败会把正常行为判成缺陷。
     */
    const seeded = list.filter((c) => c.id.startsWith("task-1794230000") || c.id.startsWith("task-1793000000") || c.id === "task-1794213100647");
    check("★ 每条有内容的会话都有可读标题",
      seeded.length > 0 && seeded.every((c) => typeof c.title === "string" && c.title.trim().length > 0),
      seeded.map((c) => c.title).join(" | "));
    check("★ 每条会话都有合法路径", list.every((c) => c.path && fs.existsSync(c.path)));

    /* 截图：真实侧栏 */
    await win.waitForTimeout(2500);
    const shot = path.join(ROOT, ".e2e-shots", `convlist-${RUN_ID}.png`);
    await win.screenshot({ path: shot, fullPage: false });
    console.log(`\n截图: ${shot}`);

    /* DOM 层面：侧栏真的渲染出了行 */
    const rowCount = await win.evaluate(() => document.querySelectorAll(".recent-item").length);
    check("★ 侧栏 DOM 真的渲染出会话行", rowCount > 0, `.recent-item = ${rowCount}`);
  }
} finally {
  await app.close().catch(() => {});
}

console.log(fails === 0 ? "\n===== 全部通过 =====" : `\n===== ${fails} 项失败 =====`);
process.exit(fails === 0 ? 0 : 1);
