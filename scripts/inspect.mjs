/**
 * DOM 校验：无法读图时用结构化断言代替"看一眼"。
 * 检查关键节点是否存在、尺寸是否合理、有没有内容溢出或空渲染。
 */
import { chromium } from "playwright";

const URL = process.env.SHOT_URL || "file:///tmp/cerebro-desktop-dist/index.html";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForTimeout(500);

const info = await page.evaluate(() => {
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  };
  return {
    shell: box(".app-shell"),
    sidebar: box(".sidebar"),
    main: box(".main-area"),
    inspector: box(".inspector"),
    topbar: box(".topbar"),
    composer: box(".composer"),
    orb: box(".orb"),
    suggestCards: document.querySelectorAll(".suggestion-card").length,
    caps: document.querySelectorAll(".capability-row span").length,
    navItems: [...document.querySelectorAll(".nav-item")].map((n) => n.textContent?.trim()),
    recents: [...document.querySelectorAll(".recent-item")].map((n) => n.textContent?.trim()),
    toolbarChips: [...document.querySelectorAll(".composer-right > *")].map((n) => n.className),
    bodyScrollW: document.body.scrollWidth,
    docScrollW: document.documentElement.scrollWidth,
    fonts: getComputedStyle(document.body).fontFamily,
  };
});
console.log(JSON.stringify(info, null, 2));

// 检查水平溢出（布局破裂的典型信号）
if (info.docScrollW > 1441) console.log("⚠️ 存在水平溢出:", info.docScrollW);

await browser.close();
