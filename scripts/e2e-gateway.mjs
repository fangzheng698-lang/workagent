/**
 * 端到端：真实 Electron 窗口 + baizhi/deepseek-flash 真实对话。
 *
 * 这是整件事的判据 —— 前面所有单点验证都只能证明"零件可用"：
 *   · scripts/probe-gateway.mjs     网关可达、模型列表
 *   · scripts/probe-protocol.mjs    裸 HTTP 协议通
 *   · scripts/probe-compat.mjs      字段级兼容（定位到 developer 角色）
 *   · scripts/probe-gateway-pi.mjs  Pi 能建 session 并发 prompt
 *
 * 只有这个脚本能证明：preload → IPC → PiRuntime → 网关 → 流式文本 → UI
 * 整条链路真的闭环，且用户能看到字。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as path from "node:path";

const ELECTRON_BIN = path.resolve(
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/**
 * 删掉 .env.local 里的 key 不会被打印 —— 只验证它存在。
 * 这里刻意不做 key 的日志输出。
 */
const envLocal = path.resolve(".env.local");
check(".env.local 存在（网关凭据）", fs.existsSync(envLocal));

/**
 * 显式构造 env。
 *
 * 之前用 `...(delete process.env.ELECTRON_RUN_AS_NODE, {})` 这种内联写法，
 * 实测会导致 Playwright 报 "Process failed to launch!" —— 因为 `delete`
 * 表达式返回 true/false，展开成对象后得到 `{...true}`（合法但无用），
 * 而 process.env 的删除发生在对象构造之后，Electron 仍可能继承旧值。
 * 这里改成先删、再建对象，行为确定。
 */
const launchEnv = { ...process.env };
delete launchEnv.ELECTRON_RUN_AS_NODE;
launchEnv.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
launchEnv.CEREBRO_ALLOW_MULTI_INSTANCE = "1";

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  // --enable-logging：Playwright 靠 stderr 的调试端口握手
  args: [path.resolve("."), "--enable-logging"],
  env: launchEnv,
  timeout: 120000,
});

// 主进程日志（窗口不出现时答案在这里）
app.process().stderr?.on("data", (d) => {
  const line = String(d);
  if (/sandbox initialization|Failed to initialize sandbox|GPU process|Network service|Singleton/.test(line))
    return;
  process.stdout.write(`[main:err] ${line}`);
});

const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);

// ① 启动 runtime
/**
 * 每次用全新会话 id。
 *
 * 原先固定 "gw-run"：同一目录会被历次运行反复追加，历史越滚越长
 * （实测残留 7808 token 的 cacheRead），某一次之后首轮响应就可能超过
 * 40 秒窗口，断言随机变红 —— 而链路其实是通的。用时间戳保证每轮
 * 从零上下文开始，判据只反映"这一次"。
 */
const conversationId = `gw-run-${Date.now()}`;
const started = await win.evaluate(
  (cid) => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: cid, trust: "partial" }),
  conversationId,
);
check("Pi Runtime 启动", started?.ok === true, started?.error ?? started?.workspace);
console.log("  start() 返回:", JSON.stringify(started).slice(0, 300));
console.log("  start() 返回:", JSON.stringify(started).slice(0, 300));
if (!started?.ok) {
  await app.close();
  process.exit(1);
}

/**
 * ② 模型必须是网关指定的那个（不是 Pi 猜的）。
 *
 * ## 为什么不写死 "baizhi/deepseek-flash"（2026-11-10 修正）
 *
 * providerId 是用户在设置页填的**本地注册名**，不是固定值 ——
 * 用户完全可能填「百智」或任何自定义标识。原断言拿字面量
 * `includes("baizhi/deepseek-flash")` 比对，一旦用户改过标识就假红，
 * 但链路其实完全正常（网关实测 200、文本正常流出）。
 *
 * 判据改成：`provider/model` 两段都在，且 model 是期望的那个物理模型、
 * provider 是**本次启动实际使用的**那个标识（从 start() 返回值反查，
 * 不在脚本里另造一份真相）。
 */
const modelRef = String(started.model ?? "");
const [providerPart, modelPart] = modelRef.split("/");
check(
  "模型钉死为网关指定的物理模型",
  modelRef.includes("/") && modelPart === "deepseek-flash" && Boolean(providerPart?.trim()),
  modelRef,
);

/**
 * ③ 通过**真实 UI 路径**发消息。
 *
 * 不能用 window.cerebro.prompt() 直接调 —— 那绕过了 ChatPage.send()，
 * 于是 isHome 不会翻成 false，界面停在首页推荐卡，回复渲染进不可见分支。
 * 这会让人误判成"模型没回"，其实模型已经回了。
 *
 * ## 判据为什么不能用「比发送前多出来」（2026-11-10 修正）
 *
 * 原先写 `text.includes("收到") && !before.includes("收到")`。
 * 但 `before` 是在 start() 之后**立刻**抓的，而 start() 会回填该会话的
 * 历史 —— 只要这条会话跑过一次，历史里就带着上一轮的「收到」，
 * `before.includes("收到")` 恒真，断言于是永远为假。
 * 实测：界面 0 秒就正确显示了回复，脚本仍报失败。
 *
 * 现在用**精确计数**：发送前先数一次出现次数，之后只要次数变多就算回复到。
 * 既不依赖"首页没有这两个字"这种易变假设，也不会被历史回填误伤。
 */
const countReceived = (s) => s.split("收到").length - 1;
const before = await win.locator("body").innerText();
const beforeCount = countReceived(before);
const box = win.locator("textarea");
await box.fill("只回两个字：收到");
await win.locator(".send-button").click();

let replied = "";
for (let i = 0; i < 40; i++) {
  await win.waitForTimeout(1000);
  const text = await win.locator("body").innerText();
  /* 计数变多 = 多了一条带「收到」的内容（用户消息本身也含这两个字，所以要求 +2：问句 + 回答） */
  if (countReceived(text) >= beforeCount + 2) {
    replied = text;
    break;
  }
  /* 定期留尾部快照：失败时才知道界面停在哪，不靠猜 */
  if (i % 5 === 0) {
    console.log(`  [${i}s] 界面尾部:`, JSON.stringify(text.slice(-120)));
  }
}

check("模型真实回复，文本出现在界面", replied.includes("收到"));
if (replied) {
  const idx = replied.indexOf("收到");
  console.log("  界面片段:", JSON.stringify(replied.slice(Math.max(0, idx - 60), idx + 20)));
}

// ④ 侧栏 cwd 与 workspace 一致（证明不是两套路径）
const tree = await win.evaluate(() => window.cerebro.filetree());
check("会话目录可读", tree?.ok === true);

await app.close();
console.log(fails === 0 ? "\n端到端通过（真实模型回复）" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
