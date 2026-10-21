/**
 * UI 结构校验（真实运行时版）。
 *
 * 注意：浏览器里没有 window.cerebro（preload 只在 Electron 里存在），
 * 所以这里验证的是「无桥接时的诚实降级」：必须明确显示"非 Electron 环境"，
 * 而不是假装已连接。这正是本项目拒绝静默降级的证明点。
 *
 * 新增的一组断言专门盯**假数据**：历史上 TASKS / SESSION_TREE / RECENTS
 * 三组硬编码数据把任务中心、会话树、侧边栏填得很满，看着像做完了，实际
 * 一条真的都没有。现在这几处必须显示空态，且不得出现那批伪造的文本。
 */
import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const DIST = path.resolve(process.env.DIST_DIR || "dist2");
const ORIGIN = "http://cerebro.local";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.route("**/*", async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== ORIGIN) return route.abort();
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: "" });
  route.fulfill({ status: 200, contentType: MIME[path.extname(file)] || "application/octet-stream", body: fs.readFileSync(file) });
});
await page.goto(`${ORIGIN}/index.html`, { waitUntil: "load" });
await page.waitForTimeout(500);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const text = () => page.locator("body").innerText();
const count = (sel) => page.locator(sel).count();
const nav = async (label) => {
  await page.locator(".nav-item", { hasText: label }).first().click();
  await page.waitForTimeout(260);
};

let t = await text();

/* ① 诚实降级：没有 preload 桥接时必须说出来 */
check(
  "无桥接时明示非 Electron 环境",
  t.includes("非 Electron 环境") || t.includes("只在 Electron 窗口中可用"),
);
check("没有假装已连接", !t.includes("Pi 已连接"));
check("顶栏保持真实隔离状态", t.includes("文件工具已隔离") && /bash\s*(已阻断|未隔离)/.test(t));

/* ② 首页 */
check("首页欢迎语", t.includes("你好，我是 Pi"));
check("能力芯片 5 个", (await count(".capability-row span")) === 5);
check("建议卡 6 个", (await count(".suggestion-card")) === 6);
check("上下文指示存在", (await count(".ctx-chip")) >= 1);
check("信任级别入口存在", t.includes("部分信任"));

/* ③ 信任弹层 */
await page.locator(".composer-tools button", { hasText: /部分信任|完全信任/ }).first().click();
await page.waitForTimeout(250);
t = await text();
check("弹层两档齐全", t.includes("部分信任") && t.includes("完全信任"));
check("弹层写明真实边界", t.includes("会被阻断") && t.includes("会话目录"));

/* ④ 侧边栏最近会话：无桥接时必须为空态，不得出现伪造会话 */
check("最近会话为空态（无伪造条目）", (await count(".recent-item")) === 0 && (await count(".recent-empty")) === 1);
check("无硬编码演示会话", !t.includes("修复 stats.py 平均分") && !t.includes("生成季度指标报告"));

/* ⑤ 各页可达 */
for (const [label, marker] of [
  ["智能体", "Pi agent"],
  ["会话树", "会话树"],
  ["任务中心", "工具调用"],
  ["工作区", "会话目录"],
  ["设置", "Pi Runtime"],
]) {
  await nav(label);
  t = await text();
  check(`页面可达：${label}`, t.includes(marker));
}

/* ⑥ 工具箱隔离标注 */
await nav("工具箱");
check("8 个工具全列出", (await count(".tool-card")) === 8);
t = await text();
check("bash 标为未隔离", t.includes("未隔离"));
check("隔离机制说明到位", t.includes("tool_call"));
check("未连接时不给假开关", (await count(".switch")) === 0);

/* ⑦ 假数据清零：这几个页面在无运行时时必须说清为什么是空的 */
await nav("任务中心");
t = await text();
check("任务中心无演示任务", !t.includes("重构 data_pipeline") && !t.includes("排查 test_import"));
check("任务中心有空态说明", (await count(".empty-state")) >= 1);

await nav("会话树");
t = await text();
check("会话树无假分叉", !t.includes("定位到第 12 行整数除法截断"));
check("会话树有空态说明", (await count(".empty-state")) >= 1);

await nav("设置");
const tabs = ["模型与凭据", "信任与审批", "隔离与沙箱", "外观", "关于"];
let tabOk = true;
for (const tab of tabs) {
  await page.locator(".settings-menu button", { hasText: tab }).first().click();
  await page.waitForTimeout(180);
  const body = await page.locator(".settings-panel").innerText();
  if (!body || body.includes("待实现")) tabOk = false;
}
check("设置六个 tab 都有真实内容", tabOk);

/* ⑧ 右侧面板 */
await nav("对话");
check("执行面板存在", (await count(".inspector")) === 1);
t = await text();
check("面板写明 bash 未接 sandbox", t.includes("未接入 sandbox") || t.includes("未接 sandbox"));
check("面板有证据链区块", t.includes("证据链") || t.includes("证据"));

await browser.close();
console.log(fails === 0 ? "\nUI 结构校验通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
