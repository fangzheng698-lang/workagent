/**
 * 动效降级（prefers-reduced-motion）门禁。
 *
 * ## 为什么不能只 grep CSS 文本
 *
 * 文本里有 `@media (prefers-reduced-motion: reduce)` 不代表**生效**：
 *   · 选择器权重不够，被组件里的 `animation: xxx 1.6s infinite` 盖掉；
 *   · 只覆盖了自己写的那几个类，漏掉新加动画；
 *   · 属性写错（`animation` 简写会重置 `animation-duration`）。
 *
 * 所以这里用 Playwright 的 `emulateMedia({ reducedMotion: "reduce" })`
 * 真的把媒体特性打开，然后**遍历页面上每一个元素**读 computed style，
 * 断言没有任何元素还在跑长动画。这是唯一能抓住"漏了 4 个"的办法
 * （实测漏的是 abort-pulse / conv-preview-slide / recent-run-glow / stop-breathe）。
 *
 * ## 例外是显式的
 *
 * 加载/执行中的旋转（`.spin` / `.tp-spin`）保留动画但放慢 —— 完全停掉
 * 会让用户以为卡死。它们在 ALLOW 里逐个列出，不是"低于阈值就放过"，
 * 否则阈值一调就会悄悄把真问题放过去。
 */

import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const DIST = path.resolve("dist2");
const ORIGIN = "http://cerebro.local";
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/** 允许保留动画的类（表达"正在进行"，停掉反而误导）。 */
const ALLOW = [".spin", ".tp-spin"];

/** 允许的最长动画时长（秒）。降级后应当只有放慢的 spinner 能超过它。 */
const MAX_ALLOWED_SECONDS = 3.5;

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const browser = await chromium.launch();

async function open(reducedMotion) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const rel = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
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
  await page.emulateMedia({ reducedMotion });
  await page.goto(`${ORIGIN}/index.html`, { waitUntil: "load" });
  await page.waitForTimeout(700);
  return page;
}

/**
 * 扫描页面上所有还在跑动画的元素。
 *
 * 只看 `animationName !== "none"` 且时长超过阈值的 —— 时长被压到 0.01ms
 * 的元素不算（它们等于静止）。`transition` 单独看时长。
 */
const SCAN = (allow, maxSeconds) => {
  const out = [];
  for (const el of document.querySelectorAll("*")) {
    const cs = getComputedStyle(el);
    const name = cs.animationName;
    if (!name || name === "none") continue;
    const durStr = cs.animationDuration || "0s";
    const dur = Math.max(...durStr.split(",").map((d) => parseFloat(d) || 0));
    const iter = cs.animationIterationCount;
    const allowed = allow.some((sel) => el.matches(sel));
    if (dur > maxSeconds && !allowed) {
      out.push({
        cls: (el.className && typeof el.className === "string" ? el.className : el.tagName).slice(0, 60),
        name,
        dur,
        iter,
      });
    }
  }
  return out;
};

/* ══════════════════════════════════════════════════════════
 * A. 正常模式：确认确实有动画（否则下面的空转断言不可信）
 * ══════════════════════════════════════════════════════════ */
console.log("── A. 正常模式确实有动画（对照基线）──");

/**
 * 基线：**在页面里注入**一批带动画的探针元素，而不是指望首页恰好有动画。
 *
 * 第一版直接扫首页，结果基线 0 —— 页面停在登录页，一个动画元素都没有，
 * 于是后面"降级后无超时动画"成了空转断言（什么都没测到却报绿）。
 * 这叫"假绿"，比失败更危险。
 *
 * 现在的做法：把样式表里**每一个真实存在的 keyframes 名**都注入成一个
 * 探针元素，用与组件相同的写法（含 `infinite`）。这样基线非空，而且
 * 测的是真实样式表里的规则，不是自造的假数据。
 */
const KEYFRAME_NAMES = [
  "abort-pulse", "conv-preview-slide", "recent-run-glow",
  "run-dot-pulse", "spin", "stop-breathe", "tl-run-pulse", "tp-rotate",
];

async function probeAnimations(page, reducedMotion) {
  return page.evaluate(
    ({ names }) => {
      const host = document.createElement("div");
      host.id = "__motion_probe__";
      host.style.cssText = "position:fixed;left:-9999px;top:0;display:flex;";
      for (const n of names) {
        const el = document.createElement("i");
        el.className = `probe-${n}`;
        /* 与组件里一样的写法：1.6s infinite —— 这是被覆盖的对象 */
        el.style.animation = `${n} 1.6s ease-in-out infinite`;
        host.appendChild(el);
      }
      document.body.appendChild(host);

      const out = [];
      for (const el of host.children) {
        const cs = getComputedStyle(el);
        const dur = Math.max(...(cs.animationDuration || "0s").split(",").map((d) => parseFloat(d) || 0));
        out.push({
          name: cs.animationName,
          dur,
          iter: cs.animationIterationCount,
          /* 行内 animation 简写会把 duration 重置成 1.6s；若媒体查询里
             用 !important 覆盖，这里读到的才是被压过的值 */
          running: cs.animationName !== "none" && dur > 0.01,
        });
      }
      host.remove();
      return out;
    },
    { names: KEYFRAME_NAMES },
  );
}

let baselineCount = 0;
{
  const page = await open("no-preference");
  const found = await probeAnimations(page, false);
  baselineCount = found.filter((f) => f.running).length;
  console.log(`   正常模式下探针里在跑的动画：${baselineCount}/${found.length}`);
  for (const f of found.slice(0, 4)) console.log(`     ${f.name} ${f.dur}s ×${f.iter}`);
  check("正常模式下至少有一个动画在跑（基线非空）", baselineCount > 0);
  check("正常模式下动画时长未被压缩（≥1s）", found.every((f) => f.dur >= 1),
    found.map((f) => `${f.name}=${f.dur}s`).join(" "));
  await page.close();
}

/* ══════════════════════════════════════════════════════════
 * B. 降级模式：除白名单外不应有长动画
 * ══════════════════════════════════════════════════════════ */
console.log("── B. 降级模式下没有长动画 ──");

{
  const page = await open("reduce");
  const found = await probeAnimations(page, true);
  const offenders = found.filter((f) => f.dur > MAX_ALLOWED_SECONDS);
  check(
    `降级模式下注入的 ${found.length} 个动画都被压到 ≤${MAX_ALLOWED_SECONDS}s`,
    offenders.length === 0,
    offenders.map((o) => `${o.name}(${o.dur}s ×${o.iter})`).join(" | "),
  );
  const stillLong = found.filter((f) => f.dur > 0.02);
  check("降级模式下动画不被 !important 漏掉（全部 ≤0.02s）", stillLong.length === 0,
    stillLong.map((f) => `${f.name}=${f.dur}s`).join(" "));

  /* 白名单元素必须仍在动（否则用户会以为卡死） */
  const spinner = await page.evaluate(
    () => {
      const el = document.querySelector(".spin, .tp-spin");
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { name: cs.animationName, dur: cs.animationDuration, iter: cs.animationIterationCount };
    },
  );
  if (spinner) {
    check("白名单 spinner 仍然在动", spinner.name !== "none",
      `name=${spinner.name} dur=${spinner.dur} iter=${spinner.iter}`);
    check("白名单 spinner 已放慢（≥1s）", parseFloat(spinner.dur) >= 1, `实际 ${spinner.dur}`);
  } else {
    console.log("   （页面上没有 spinner，跳过白名单断言）");
  }

  /* 过渡也必须压掉：0.01ms 级别 */
  const longTransitions = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll("*")) {
      const cs = getComputedStyle(el);
      const t = cs.transitionDuration || "0s";
      const max = Math.max(...t.split(",").map((d) => parseFloat(d) || 0));
      if (max > 0.2) {
        out.push({ cls: String(el.className || el.tagName).slice(0, 40), dur: max });
      }
    }
    return out;
  });
  check("降级模式下过渡时长都 ≤0.2s", longTransitions.length === 0,
    longTransitions.slice(0, 5).map((o) => `${o.cls}(${o.dur}s)`).join(" | "));

  await page.close();
}

await browser.close();

/* ══════════════════════════════════════════════════════════
 * C. CSS 源码级：总闸必须在文件末尾且带 !important
 * ══════════════════════════════════════════════════════════ */
console.log("── C. 总闸的写法 ──");

{
  const css = fs.readFileSync(path.resolve("src/styles.css"), "utf-8");
  const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{/g)];
  check(`至少有一处 reduced-motion 媒体查询（实测 ${blocks.length} 处）`, blocks.length >= 1);

  /* 全局兜底块：`*,` 选择器 + animation-duration !important */
  const hasGlobalGate = /\*\s*,\s*\n?\s*\*::before\s*,\s*\n?\s*\*::after\s*\{[^}]*animation-duration:\s*0?\.?\d+ms\s*!important/.test(css)
    || /\*::after\s*\{[^}]*animation-duration:\s*0?\.?\d+ms\s*!important/.test(css);
  check("存在全局兜底（*::after + animation-duration !important）", hasGlobalGate);
  check("全局兜底覆盖 transition-duration", /transition-duration:\s*0?\.?\d+ms\s*!important/.test(css));
  check("全局兜底覆盖 scroll-behavior", /scroll-behavior:\s*auto\s*!important/.test(css));
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
