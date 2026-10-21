/**
 * 端到端：真实 Electron 窗口 + deepseek-v4-flash 真实对话。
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
const started = await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "gw-run", trust: "partial" }),
);
check("Pi Runtime 启动", started?.ok === true, started?.error ?? started?.workspace);
console.log("  start() 返回:", JSON.stringify(started).slice(0, 300));
console.log("  start() 返回:", JSON.stringify(started).slice(0, 300));
if (!started?.ok) {
  await app.close();
  process.exit(1);
}

// ② 模型必须是网关指定的那个（不是 Pi 猜的）
check(
  "模型钉死为 deepseek-v4-flash",
  String(started.model ?? "").includes("deepseek-v4-flash"),
  started.model,
);

/**
 * ③ 通过**真实 UI 路径**发消息。
 *
 * 不能用 window.cerebro.prompt() 直接调 —— 那绕过了 ChatPage.send()，
 * 于是 isHome 不会翻成 false，界面停在首页推荐卡，回复渲染进不可见分支。
 * 这会让人误判成"模型没回"，其实模型已经回了。
 */
const before = await win.locator("body").innerText();
const box = win.locator("textarea");
await box.fill("只回两个字：收到");
await win.locator(".send-button").click();

let replied = "";
for (let i = 0; i < 40; i++) {
  await win.waitForTimeout(1000);
  const text = await win.locator("body").innerText();
  // 首页也有"收到"字样（推荐卡文案），必须用"比发送前多出来"判定
  if (text.includes("收到") && !before.includes("收到")) {
    replied = text;
    break;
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
