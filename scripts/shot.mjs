/**
 * 视觉验收：Playwright + 本地文件路由（不需要起 HTTP 服务）。
 *
 * 为什么不用 file:// ：生产构建的 ES module 在 file:// 下会被 CORS 拦死，
 * 页面白屏——那不是布局问题，会被误判成样式 bug。
 * 也不用外部 server：后台进程在沙箱里会被回收。
 * 这里用 page.route 把 http 请求映射到 dist 目录，纯进程内完成。
 *
 * 运行：PLAYWRIGHT_BROWSERS_PATH=... node scripts/shot.mjs
 */
import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const DIST = path.resolve(process.env.DIST_DIR || "dist2");
const OUT = path.resolve(".shot");
const ORIGIN = "http://cerebro.local";
fs.mkdirSync(OUT, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

// 拦截所有请求，从 dist 目录读文件
await page.route("**/*", async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== ORIGIN) return route.abort(); // 屏蔽 Google Fonts 等外网请求
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) {
    return route.fulfill({ status: 404, body: "not found" });
  }
  route.fulfill({
    status: 200,
    contentType: MIME[path.extname(file)] || "application/octet-stream",
    body: fs.readFileSync(file),
  });
});

await page.goto(`${ORIGIN}/index.html`, { waitUntil: "load" });
await page.waitForTimeout(500);

const shot = async (name) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log("shot:", name);
};

const sanity = await page.evaluate(() => ({
  shell: !!document.querySelector(".app-shell"),
  nav: [...document.querySelectorAll(".nav-item")].map((n) => n.textContent?.trim()),
  cards: document.querySelectorAll(".suggestion-card").length,
  overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
}));
console.log("sanity:", JSON.stringify(sanity));
if (!sanity.shell) {
  console.error("页面未渲染，检查构建产物或路由");
  await browser.close();
  process.exit(1);
}

await shot("01-home");

await page.locator(".recent-item", { hasText: "修复 stats.py" }).first().click();
await page.waitForTimeout(420);
await shot("02-conversation");

const trustBtn = page.locator(".composer-tools button", { hasText: /部分信任|完全信任/ }).first();
if (await trustBtn.count()) {
  await trustBtn.click();
  await page.waitForTimeout(300);
  await shot("03-trust-pop");
  await page.mouse.click(200, 120);
  await page.waitForTimeout(200);
}

for (const [nav, name] of [
  ["智能体", "04-agents"],
  ["会话树", "05-tree"],
  ["任务中心", "06-tasks"],
  ["工具箱", "07-tools"],
  ["工作区", "08-workspace"],
  ["设置", "09-settings"],
]) {
  await page.locator(".nav-item", { hasText: nav }).first().click();
  await page.waitForTimeout(320);
  await shot(name);
}

await browser.close();
console.log("done");
