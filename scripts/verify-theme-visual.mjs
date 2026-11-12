/**
 * 暗色模式视觉验收。
 *
 * ## 为什么必须看真图，而不是只断言 CSS 文本
 *
 * `verify-theme.mjs` 证明了"令牌定义齐全、两处色值一致、没有残留白底"。
 * 但这些都不能证明**画出来是对的** —— 常见的翻车方式是：
 *
 *   · 令牌都在，但某个组件用了写死的 `rgba(0,0,0,.5)` 阴影，暗色下变成
 *     一块脏斑；
 *   · 文字色换了，但 `opacity` 叠在深底上导致对比度不足，字看不清；
 *   · 某个容器没设背景，浮在深色画布上变成一块透明白。
 *
 * 这些只有截图能看出来。所以这里起真实浏览器画两套主题，并把
 * **对比度**做量化断言：正文文字与背景的 WCAG 对比度必须 ≥ 4.5。
 *
 * ## 运行
 *
 *   node scripts/verify-theme-visual.mjs
 */

import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as zlib from "node:zlib";

const DIST = path.resolve("dist2");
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

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const browser = await chromium.launch();

async function openWith(theme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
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
  /* 主题在首屏前由 initTheme 从 localStorage 读 —— 先注入再导航 */
  await page.addInitScript((t) => {
    try { localStorage.setItem("cortex:theme", t); } catch { /* 忽略 */ }
  }, theme);
  await page.goto(`${ORIGIN}/index.html`, { waitUntil: "load" });
  await page.waitForTimeout(700);
  return page;
}

/** 在页面里算某个元素的实际背景色（向上找到第一个不透明的背景）。 */
const BG_OF = `(el) => {
  let cur = el;
  while (cur && cur !== document.documentElement) {
    const bg = getComputedStyle(cur).backgroundColor;
    const m = bg.match(/rgba?\\(([^)]+)\\)/);
    if (m) {
      const parts = m[1].split(",").map((s) => parseFloat(s));
      const a = parts.length > 3 ? parts[3] : 1;
      if (a > 0.6) return bg;
    }
    cur = cur.parentElement;
  }
  return getComputedStyle(document.body).backgroundColor;
}`;

/** WCAG 对比度。 */
const CONTRAST = `([fg, bg]) => {
  const parse = (s) => {
    const m = s.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return [0, 0, 0];
    return m[1].split(",").slice(0, 3).map((v) => parseFloat(v));
  };
  const lum = (rgb) => {
    const f = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };
  const a = lum(parse(fg)), b = lum(parse(bg));
  const hi = Math.max(a, b), lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}`;

for (const theme of ["light", "dark"]) {
  console.log(`\n── ${theme} ──`);
  const page = await openWith(theme);

  const state = await page.evaluate(() => ({
    applied: document.documentElement.dataset.theme ?? "(无属性)",
    bodyBg: getComputedStyle(document.body).backgroundColor,
    shellBg: document.querySelector(".app-shell")
      ? getComputedStyle(document.querySelector(".app-shell")).backgroundColor
      : null,
    textColor: getComputedStyle(document.documentElement).color,
  }));
  console.log(`   data-theme=${state.applied}  body=${state.bodyBg}  text=${state.textColor}`);

  const isDark = theme === "dark";
  check("body 有不透明底色（不靠根背景透传）",
    state.bodyBg !== "rgba(0, 0, 0, 0)" && state.bodyBg !== "transparent", `实际 ${state.bodyBg}`);
  /* 画布亮度：深色主题下 body 背景必须真的暗 */
  const bodyLum = await page.evaluate(`(() => {
    const m = getComputedStyle(document.body).backgroundColor.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return 1;
    const [r,g,b] = m[1].split(",").slice(0,3).map(Number);
    const f = (c) => { const v=c/255; return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4); };
    return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);
  })()`);
  check(
    isDark ? `画布足够暗（亮度 ${bodyLum.toFixed(3)} < 0.20）` : `画布足够亮（亮度 ${bodyLum.toFixed(3)} > 0.80）`,
    isDark ? bodyLum < 0.2 : bodyLum > 0.8,
  );

  /* 关键文字节点的对比度 */
  const probes = await page.evaluate(`(() => {
    const bgOf = ${BG_OF};
    const contrast = ${CONTRAST};
    const pick = (sel, label) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      const bg = bgOf(el);
      return { label, sel, fg: cs.color, bg, ratio: contrast([cs.color, bg]) };
    };
    return [
      pick(".app-shell", "根容器"),
      pick(".sidebar", "侧栏"),
      pick(".brand-name", "品牌名"),
      pick(".nav-item", "导航项"),
      pick(".recent-item", "会话项"),
      pick("h1", "标题"),
      pick("textarea", "输入框"),
      pick(".composer input", "输入框(备选)"),
    ].filter(Boolean);
  })()`);

  for (const p of probes) {
    if (p.label === "根容器" || p.label === "侧栏") continue; /* 容器自身文字不是主要阅读对象 */
    check(`${p.label} 对比度 ${p.ratio.toFixed(1)} ≥ 4.5`, p.ratio >= 4.5, `fg=${p.fg} bg=${p.bg}`);
  }

  await page.evaluate(() => {
    const el = document.querySelector(".chat-scroll, .conversation, .chat-area");
    if (el) el.scrollTop = 0;
  });
  await page.screenshot({ path: path.join(OUT, `theme-${theme}-home.png`) });

  /* 进一个会话看正文区 */
  const item = page.locator(".recent-item").first();
  if (await item.count()) {
    await item.click();
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(OUT, `theme-${theme}-chat.png`) });

    const chatProbes = await page.evaluate(`(() => {
      const bgOf = ${BG_OF};
      const contrast = ${CONTRAST};
      const out = [];
      for (const [sel, label] of [
        [".conversation", "对话区"],
        [".msg-text, .markdown, .bubble", "消息正文"],
        [".tool-row, .tool-line", "工具行"],
      ]) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const cs = getComputedStyle(el);
        const bg = bgOf(el);
        out.push({ label, fg: cs.color, bg, ratio: contrast([cs.color, bg]) });
      }
      return out;
    })()`);
    for (const p of chatProbes) {
      check(`[对话] ${p.label} 对比度 ${p.ratio.toFixed(1)} ≥ 4.5`, p.ratio >= 4.5, `fg=${p.fg} bg=${p.bg}`);
    }
  }

  await page.close();
}

await browser.close();

/* ══════════════════════════════════════════════════════════
 * 像素统计（关键：这是唯一能抓住"CSS 都对但页面全白"的断言）
 * ══════════════════════════════════════════════════════════ */
console.log("\n── 像素统计（截图实际画出来的样子）──");

/**
 * ## 为什么必须有这一段
 *
 * 上一版门禁只断言了 `body` 的背景色和文字对比度 —— 全部通过，
 * 但截图里 **96.8% 的像素是白色**。根因是登录页的 `radial-gradient`
 * 里写死了 `#eaf1ff / #f4f7fc`，令牌化脚本只处理"整值就是一个颜色"的
 * 属性，复合渐变被跳过；而 `body` 的背景色断言看不到渐变。
 *
 * 教训：**computed style 对不等于画出来对**。所以这里解 PNG 直接数像素。
 */
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, ct = 0;
  const chunks = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    if (type === "IHDR") {
      w = buf.readUInt32BE(pos + 8);
      h = buf.readUInt32BE(pos + 12);
      ct = buf[pos + 17];
    } else if (type === "IDAT") {
      chunks.push(buf.subarray(pos + 8, pos + 8 + len));
    }
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const bpp = ct === 6 ? 4 : 3;
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
  let i = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[i++];
    const line = Buffer.from(raw.subarray(i, i + stride));
    i += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 1) line[x] = (line[x] + a) & 255;
      else if (filter === 2) line[x] = (line[x] + b) & 255;
      else if (filter === 3) line[x] = (line[x] + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        line[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
    line.copy(out, y * stride);
    prev = line;
  }
  return { w, h, bpp, px: out };
}

function luminanceShare(file) {
  const { w, h, bpp, px } = decodePng(fs.readFileSync(file));
  let light = 0, dark = 0, total = 0;
  for (let y = 0; y < h; y += 4) {
    for (let x = 0; x < w; x += 4) {
      const o = (y * w + x) * bpp;
      const lum = (0.2126 * px[o] + 0.7152 * px[o + 1] + 0.0722 * px[o + 2]) / 255;
      total++;
      if (lum > 0.75) light++;
      if (lum < 0.25) dark++;
    }
  }
  return { light: light / total, dark: dark / total };
}

for (const [theme, want] of [["dark", "dark"], ["light", "light"]]) {
  const file = path.join(OUT, `theme-${theme}-home.png`);
  if (!fs.existsSync(file)) {
    check(`${theme} 截图存在`, false, file);
    continue;
  }
  const s = luminanceShare(file);
  if (want === "dark") {
    check(`暗色截图里暗像素占多数（${(s.dark * 100).toFixed(1)}%）`, s.dark > 0.6, `亮像素 ${(s.light * 100).toFixed(1)}%`);
    check(`暗色截图里没有成片亮块（亮像素 ${(s.light * 100).toFixed(1)}% < 5%）`, s.light < 0.05);
  } else {
    check(`浅色截图里亮像素占多数（${(s.light * 100).toFixed(1)}%）`, s.light > 0.6, `暗像素 ${(s.dark * 100).toFixed(1)}%`);
  }
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
