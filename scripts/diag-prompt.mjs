/** 诊断：prompt 之后到底发生了什么（事件流 / DOM 文本） */
import { _electron as electron } from "playwright";
import * as path from "node:path";

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";

const app = await electron.launch({ executablePath: bin, args: [path.resolve("."), "--enable-logging"], env, timeout: 90000 });
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);

// 收集所有 runtime 事件（在 renderer 侧挂监听）
await win.evaluate(() => {
  window.__ev = [];
  window.cerebro.onEvent((e) => window.__ev.push(e));
});

const started = await win.evaluate(() => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "diag", trust: "partial" }));
console.log("start:", JSON.stringify(started));

await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
await win.waitForTimeout(20000);

const ev = await win.evaluate(() => window.__ev ?? []);
const kinds = {};
for (const e of ev) kinds[e.type] = (kinds[e.type] ?? 0) + 1;
console.log("事件统计:", JSON.stringify(kinds));
console.log("text 拼接:", JSON.stringify(ev.filter(e => e.type === "text").map(e => e.delta).join("")));
console.log("error 事件:", JSON.stringify(ev.filter(e => e.type === "error").slice(0, 2)));

const body = await win.locator("body").innerText();
console.log("DOM 含收到:", body.includes("收到"));
console.log("DOM 尾部:", JSON.stringify(body.slice(-400)));

await app.close();
process.exit(0);
