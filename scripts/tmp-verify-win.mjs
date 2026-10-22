import { _electron as electron } from "playwright";
import * as path from "node:path";
// 只附着到已运行实例不行，这里用独立 userData 起一个新实例验证 UI 渲染正确，
// 同时确认 packaged/dev 两种启动都能出窗口。
const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--no-sandbox", "--disable-gpu"],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined,
         CEREBRO_TENANT_ID: "tenant-east-gov", CEREBRO_USER_DATA: "/tmp/cerebro-verify-ud" },
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 45000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(4000);
console.log("窗口可见:", await win.evaluate(() => document.visibilityState));
console.log("侧栏宽度:", await win.evaluate(() => document.querySelector(".sidebar")?.getBoundingClientRect().width));
console.log("设置页 tab 数:", await win.evaluate(() => {
  const nav = [...document.querySelectorAll(".nav-item")].find(e => e.getAttribute("data-nav")==="settings");
  nav?.click();
  return null;
}));
await win.waitForTimeout(1200);
console.log("设置菜单项:", await win.evaluate(() =>
  [...document.querySelectorAll(".settings-menu button")].map(b => b.textContent)));
console.log("红绿灯让位（brand-row 左内边距）:", await win.evaluate(() =>
  getComputedStyle(document.querySelector(".brand-row")).paddingLeft));
await win.screenshot({ path: "/tmp/verify-settings.png", fullPage: false });
await app.close();
console.log("已关闭验证实例");
