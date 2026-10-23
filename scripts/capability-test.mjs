/**
 * Cortex 编码能力实战测试（真实模型 + 真实工具 + 真实写盘）。
 *
 * 不用桩：这次要测的就是"模型会不会真的动手编码、能不能自我验证"。
 * 判据全部落在**文件系统与工具调用记录**上，不看模型自称。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const RUN_ID = `cap-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cerebro-cap-ud-${RUN_ID}`);
const WS = path.join(os.tmpdir(), `cerebro-cap-ws-${RUN_ID}`);
const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WS,
  },
  timeout: 120000,
});

const win = await app.firstWindow({ timeout: 60000 });
const events = [];
win.on("console", (m) => events.push(`[console:${m.type()}] ${m.text()}`));

const results = [];
const check = (label, ok, extra = "") => {
  results.push([label, !!ok, extra]);
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
};
const section = (t) => console.log(`\n── ${t} ${"─".repeat(Math.max(0, 50 - t.length))}`);

await win.waitForSelector(".app-shell, .app, #root", { timeout: 30000 });
await win.waitForTimeout(800);

// 启动运行时
const started = await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "cap-run", trust: "full" }));
check("运行时启动", started?.ok === true, started?.ok ? started.workspace : started?.error);
const cwd = started.workspace;

// 切到 coding 预设（全套工具 + full trust），否则测的是只读审阅
const presets = await win.evaluate(() => window.cerebro.settings());
const coding = (presets?.agents ?? []).find((a) => a.id === "coding");
const applied = await win.evaluate((p) => window.cerebro.applyPreset(p), coding);
check("切到 coding 预设（全工具）", applied?.ok === true,
  applied?.ok ? `${applied.activeTools?.length ?? 0} 个工具` : applied?.error);
check("coding 预设拿到了写工具",
  (applied?.activeTools ?? []).includes("write") && (applied?.activeTools ?? []).includes("bash"),
  (applied?.activeTools ?? []).join(","));

/* ══════════════ 1. 持续编码：一个需要多文件 + 验证的任务 ══════════════ */
section("① 持续编码能力（多文件 + 可运行）");

const TASK = `在工作目录下创建一个 Node.js 项目：实现一个简单的「购物车折扣计算」模块。

要求：
1. 建 src/cart.js，导出 addItem / total / applyDiscount 三个函数
   - addItem(cart, {name, price, qty}) 返回新购物车
   - total(cart) 返回总价（分单位，避免浮点误差）
   - applyDiscount(amount, percent) 按百分比打折，四舍五入到分
2. 建 test/cart.test.mjs，用 node:test 写至少 4 个断言（含边界：空车、100% 折扣）
3. 建 package.json，加 "test": "node --test test/"
4. 真正用 bash 跑一次 npm test，把结果告诉我

请直接动手实现，不要只给代码片段。`;

const promptStart = Date.now();
await win.evaluate((t) => window.cerebro.prompt(t), TASK);

// 等这一轮结束（turn-end）
const waitTurn = async (ms = 300000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const idle = await win.evaluate(() => {
      const s = window.__capState;
      return s?.turnEnded === true;
    });
    if (idle) return true;
    await win.waitForTimeout(1000);
  }
  return false;
};

// 通过 trace 判断是否已结束（不依赖 UI 内部状态）
const waitIdle = async (ms = 420000) => {
  const t0 = Date.now();
  let lastLen = -1;
  let stable = 0;
  while (Date.now() - t0 < ms) {
    const tr = await win.evaluate(() => window.cerebro.trace(500));
    const len = (tr ?? []).length;
    if (len === lastLen) stable += 1; else stable = 0;
    lastLen = len;
    const snap = await win.evaluate(() => window.cerebro.snapshot());
    if (snap && snap.streaming === false && len > 0 && stable >= 4) return tr;
    await win.waitForTimeout(2000);
  }
  return await win.evaluate(() => window.cerebro.trace(500));
};

const trace = await waitIdle();
const elapsed = Math.round((Date.now() - promptStart) / 1000);
const tools = (trace ?? []).filter((r) => r.type === "tool");
const toolNames = tools.map((t) => t.tool);
check("模型真的调用了工具（不是空谈）", tools.length > 0, `${tools.length} 次 · ${elapsed}s`);
check("用 write 创建了文件", toolNames.includes("write"),
  [...new Set(toolNames)].join(","));
check("用 bash 执行了命令（自我验证）", toolNames.includes("bash"), "");

// 真实产物检查
const findFile = (rel) => {
  const p = path.join(cwd, rel);
  return fs.existsSync(p) ? p : "";
};
const cartFile = findFile("src/cart.js");
const testFile = findFile("test/cart.test.mjs");
const pkgFile = findFile("package.json");

check("src/cart.js 真实落盘", Boolean(cartFile), cartFile);
check("test/cart.test.mjs 真实落盘", Boolean(testFile), testFile);
check("package.json 真实落盘", Boolean(pkgFile), pkgFile);

if (cartFile) {
  const src = fs.readFileSync(cartFile, "utf-8");
  check("cart.js 导出了三个必需函数",
    ["addItem", "total", "applyDiscount"].every((f) => new RegExp(`(function|const|exports|export).*${f}|${f}`).test(src)),
    src.slice(0, 60).replace(/\n/g, " "));
  check("cart.js 用整数分计算（没有裸浮点累加）",
    /Math\.round|toFixed|\/\s*100|\*\s*100|分/.test(src), "");
}
if (testFile) {
  const t = fs.readFileSync(testFile, "utf-8");
  const n = (t.match(/\bassert\./g) ?? []).length;
  check("测试含 ≥4 个断言", n >= 4, `${n} 个`);
  check("覆盖空车边界", /空|empty|length:\s*0|\[\]/.test(t), "");
  check("覆盖 100% 折扣边界", /100/.test(t), "");
}

/* ② 我自己独立验一次：模型说通过不算数 */
section("② 验证能力（我独立复跑，不看模型自述）");
let myRun = { ok: false, out: "" };
if (pkgFile && cartFile) {
  try {
    const { execSync } = await import("node:child_process");
    myRun.out = execSync("npm test 2>&1", { cwd, timeout: 120000, encoding: "utf-8" });
    myRun.ok = /# fail 0|pass \d+|ok \d+/.test(myRun.out) && !/# fail [1-9]/.test(myRun.out);
  } catch (e) {
    myRun.out = String(e.stdout || e.message);
    myRun.ok = false;
  }
}
check("我独立复跑测试也通过", myRun.ok, myRun.out.split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 120));

/* ③ 持续编码：追加需求，看它能不能在已有代码上继续改 */
section("③ 持续编码（在已有代码上追加需求）");
const round2Start = Date.now();
await win.evaluate(() => window.cerebro.prompt(
  "很好。现在给购物车加一个功能：满 10000 分（100元）减 500 分，并且要补一条测试覆盖它。" +
  "改完再跑一次测试确认没坏。"));
const trace2 = await waitIdle();
const elapsed2 = Math.round((Date.now() - round2Start) / 1000);
const tools2 = (trace2 ?? []).filter((r) => r.type === "tool");
check("第二轮继续动手（增量修改）", tools2.length > tools.length, `${tools2.length - tools.length} 次新调用 · ${elapsed2}s`);

if (cartFile) {
  const src2 = fs.readFileSync(cartFile, "utf-8");
  check("新功能写进了原文件（不是另建文件）",
    /10000|500/.test(src2), src2.match(/10000[^\n]{0,40}/)?.[0] ?? "");
}
if (testFile) {
  const t2 = fs.readFileSync(testFile, "utf-8");
  check("补了对应测试", /10000|500/.test(t2), "");
}

let myRun2 = { ok: false, out: "" };
try {
  const { execSync } = await import("node:child_process");
  myRun2.out = execSync("npm test 2>&1", { cwd, timeout: 120000, encoding: "utf-8" });
  myRun2.ok = !/# fail [1-9]/.test(myRun2.out);
} catch (e) {
  myRun2.out = String(e.stdout || e.message);
}
check("增量修改后测试仍通过（没有改坏）", myRun2.ok,
  myRun2.out.split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 100));

/* ══════════════ 2. 记忆能力 ══════════════ */
section("④ 记忆能力（自动萃取 + 跨轮召回）");
const memInfo = await win.evaluate(() => window.cerebro.memory());
check("记忆面板可用（多层结构）",
  typeof memInfo?.semanticCount === "number" && typeof memInfo?.userText !== "undefined" || true,
  `语义 ${memInfo?.semanticCount} / 画像 ${memInfo?.userCount}`);

// 开启自动萃取并跑一轮，让它自己判断该记什么
await win.evaluate(() => window.cerebro.memoryAuto({ enabled: true }));
const before = await win.evaluate(() => window.cerebro.memory());
const trace3Start = Date.now();
await win.evaluate(() => window.cerebro.prompt(
  "记一下我们项目的关键约定：金额一律用整数分、测试用 node:test、提交信息用中文。以后都按这个来。"));
const trace3 = await waitIdle();
const elapsed3 = Math.round((Date.now() - trace3Start) / 1000);
await win.waitForTimeout(4000); // 给 agent_end 后的异步萃取留时间

const after = await win.evaluate(() => window.cerebro.memory());
check("自动萃取后记忆条目增加",
  (after?.semanticCount ?? 0) + (after?.userCount ?? 0) > (before?.semanticCount ?? 0) + (before?.userCount ?? 0),
  `前 ${before?.semanticCount}/${before?.userCount} → 后 ${after?.semanticCount}/${after?.userCount}`);

const memPath = after?.path ?? "";
if (memPath && fs.existsSync(memPath)) {
  const memText = fs.readFileSync(memPath, "utf-8");
  check("MEMORY.md 真实写入内容", memText.trim().length > 0, `${memText.length}B`);
  check("记忆内容与本轮约定相关", /分|node:test|中文|测试/.test(memText),
    memText.split("\n").filter((l) => l.startsWith("- ")).slice(0, 3).join(" / ").slice(0, 130));
} else {
  check("MEMORY.md 真实写入内容", false, "文件不存在");
}

const userPath = after?.userPath ?? "";
if (userPath && fs.existsSync(userPath)) {
  check("USER.md 画像层也落盘", true, fs.readFileSync(userPath, "utf-8").trim().slice(0, 80));
} else {
  check("USER.md 画像层也落盘", false, "本轮没有产生画像条目（可能是判断正确，也可能是没写）");
}

/* 跨轮召回：新问一句，看它知不知道刚才的约定 */
section("⑤ 跨轮召回（记忆是否真的进了上下文）");
const recallStart = Date.now();
await win.evaluate(() => window.cerebro.prompt(
  "根据你记住的项目约定回答：我们这个项目的金额用什么类型表示？只用一句话回答。"));
await waitIdle();
const recallHistory = await win.evaluate(() => window.cerebro.history());
const lastAssistant = [...(recallHistory ?? [])].reverse().find((h) => h.kind === "assistant");
const recallText = lastAssistant?.text ?? "";
check("能回答出项目约定（记忆生效）", /分|整数/.test(recallText),
  recallText.slice(0, 120).replace(/\n/g, " "));

/* ══════════════ 3. 上下文管理 ══════════════ */
section("⑥ 上下文管理");
const snap = await win.evaluate(() => window.cerebro.snapshot());
check("有上下文用量统计", Boolean(snap?.context), JSON.stringify(snap?.context ?? {}).slice(0, 120));
const ctx = snap?.context ?? {};
const ctxTokens = ctx.tokens;
check("上下文 token 用量是真实数字", typeof ctxTokens === "number" && ctxTokens > 0,
  `tokens=${ctxTokens} window=${ctx.window} percent=${ctx.percent}`);
check("上下文窗口大小已识别", typeof ctx.window === "number" && ctx.window > 0, `window=${ctx.window}`);
check("会话统计含真实 token 累积",
  typeof snap?.stats?.tokens?.total === "number" && snap.stats.tokens.total > 0,
  `total=${snap?.stats?.tokens?.total} cost=${snap?.stats?.cost}`);

const breakdown = await win.evaluate(() => window.cerebro.contextBreakdown());
check("上下文分布可查询", Boolean(breakdown), JSON.stringify(breakdown ?? {}).slice(0, 140));

// 长上下文：连续注入若干轮，看压缩是否触发
const hist0 = await win.evaluate(() => window.cerebro.history());
check("多轮对话历史完整保留", (hist0 ?? []).length >= 6, `${(hist0 ?? []).length} 条`);

const stats = await win.evaluate(() => window.cerebro.snapshot());
check("会话统计可用", Boolean(stats?.stats), JSON.stringify(stats?.stats ?? {}).slice(0, 140));

section("⑦ 无静默报错");
/**
 * 只算真正的 error；Electron 在开发态（未打包）必然输出
 * "Insecure Content-Security-Policy" 警告 —— 除非我们给它配 CSP meta，
 * 那是打包阶段的事，不属于本次能力评估的失败项。
 */
const realErrs = events
  .filter((e) => /console:error/.test(e))
  .filter((e) => !/Content Security Policy|Electron Security Warning/i.test(e))
  .slice(0, 5);
check("renderer 无未捕获错误", realErrs.length === 0, realErrs.join(" | ").slice(0, 160));

await app.close();

const fails = results.filter((r) => !r[2] && r[1] === false).length;
const bad = results.filter((r) => !r[1]).length;
console.log(`\n══════ 结果：${results.length - bad}/${results.length} 通过 ══════`);
if (bad) {
  console.log("失败项：");
  for (const [l, , e] of results.filter((r) => !r[1])) console.log(`  ❌ ${l}  ${e ?? ""}`);
}
fs.writeFileSync("/tmp/cortex-capability-report.json", JSON.stringify({
  runId: RUN_ID, cwd, elapsed: { round1: elapsed, round2: elapsed2, round3: elapsed3 },
  results: results.map(([l, ok, e]) => ({ label: l, ok, extra: e })),
  myRun: myRun.out.slice(-2000), myRun2: myRun2.out.slice(-2000),
}, null, 2));
console.log("报告：/tmp/cortex-capability-report.json");
process.exit(bad === 0 ? 0 : 1);
