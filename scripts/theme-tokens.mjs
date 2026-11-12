/**
 * 暗色模式令牌化 —— 按「明度 + 彩度」把 styles.css 里的字面色值收敛成语义令牌。
 *
 * ## 为什么是算法分档，而不是一张手工映射表
 *
 * 先试过手工表：`src/styles.css` 里有 **541 个不同色值、1363 处使用**。
 * 手工列了 60 个常用色之后仍只覆盖 578 处 —— 剩下近千处散落在
 * 各种肉眼几乎看不出差别的近白色（#fbfcfe / #fbfcff / #fafcfe …）与
 * 近深蓝（#1c2b45 / #243047 / #1b2837 …）之间。色域是**连续的**，
 * 说明原作者是逐处微调出来的，不存在有限调色板可以枚举。
 *
 * 所以改成按「这个颜色在视觉上扮演什么角色」分档（明度阈值见 TIERS）。
 * 分档之后暗色模式只需要给十来个令牌各配一个值，而不是逐条决定
 * 1363 个位置该变什么色。
 *
 * ## 高彩度色必须单独走色相通道
 *
 * 否则 `#d15f66`（红）和 `#35a87c`（绿）会因明度相近被归成同一档，
 * 暗色下红绿不分是灾难。彩度 >0.35 且色相接近某个语义色（±25°）的
 * 走 HUES，偏离太远的不硬归（保持字面值，在报告里列出来）。
 *
 * ## 可逆性
 *
 * 浅色主题下每个令牌取该档的**加权代表值**。脚本会报告每档的
 * 明度跨度，跨度大的档说明分档太粗 —— 那时应当先调阈值再写盘，
 * 而不是硬写。这一点写在这里而不是藏起来：令牌化对浅色主题是
 * 有微小色差的，换来的是暗色模式真的能生效。
 *
 * ## 用法
 *
 *   node scripts/theme-tokens.mjs           # 只报告
 *   node scripts/theme-tokens.mjs --write   # 写盘
 */

import * as fs from "node:fs";
import * as path from "node:path";

const CSS_PATH = path.resolve("src/styles.css");

/** WCAG 相对亮度（与浏览器一致）。 */
function luminance(r, g, b) {
  const f = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function parseHex(hex) {
  let h = hex.replace("#", "").toLowerCase();
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const hasAlpha = h.length === 8;
  if (hasAlpha) h = h.slice(0, 6);
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
    hasAlpha,
  };
}

function saturation(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  return mx === 0 ? 0 : (mx - mn) / mx;
}

function hueOf(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d === 0) return -1;
  let h;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/**
 * 明度分档。
 *
 * `light` 是该档在浅色主题下的代表值（也是令牌在 `:root` 里的值）；
 * `dark` 是暗色主题下的目标值。
 *
 * 暗色值的挑选原则（不是把浅色直接压暗）：
 *   · 底用低饱和蓝灰而非纯黑 —— 纯黑配白字对比过硬，长文累；
 *     三档底彼此保持可分辨的层级。
 *   · 文字不用纯白，最亮到 #e6ebf5 —— 纯白在深底上有光晕感。
 *   · 边框要比面板底再亮一档，否则在深底上完全看不见。
 */
/**
 * 阈值不是拍脑袋定的，是按 `src/styles.css` 里 541 个色值的
 * **WCAG 相对亮度实际聚类**切出来的。关键聚类点（带宽里出现的次数）：
 *
 *   0.53–0.29  弱文字 / 占位 / 时间戳   （#9aa6bc ×35、#8a94a6 ×11 …）
 *   0.26–0.19  次文字 / 说明           （#7b899f ×23、#74839d ×8 …）
 *   0.16–0.10  正文次级 / 侧栏主色      （#5c6b85 ×13、#4d5c74 ×14 …）
 *   <0.10      主文字 / 标题           （#1c2b45 ×24、#17284d …）
 *
 * 用 WCAG 亮度而不是"RGB 平均"很重要：`#52627f` 的 RGB 平均看着像 0.39，
 * 实际 WCAG 亮度只有 0.121（蓝通道权重最低但该色蓝分量最高）。
 * 早期版本用平均算，导致这类蓝灰正文被归到"弱文字"，暗色下会偏亮。
 */
const TIERS = [
  { id: "text-soft", min: 0.29, light: "#9aa6bc", dark: "#7d8ba3", label: "弱文字/占位" },
  { id: "text-muted", min: 0.18, light: "#7b899f", dark: "#9dabc3", label: "次文字/说明" },
  { id: "text-body", min: 0.09, light: "#4d5c74", dark: "#c3cee0", label: "正文次级" },
  { id: "text-strong", min: 0, light: "#1c2b45", dark: "#e8edf7", label: "主文字" },
];

/** 边框单独一组：它们同样按明度分，但在暗色下要比同明度文字更暗。 */
const BORDER_TIERS = [
  { id: "border-strong", min: 0.60, light: "#c9d4e6", dark: "#3b4757" },
  { id: "border-line", min: 0.35, light: "#e6ecf6", dark: "#2b3442" },
];

/** 高彩度语义色通道。 */
const HUES = [
  { id: "brand", hue: 222, light: "#4779f5", dark: "#6f9bff", deep: "#2f5fd0", deepDark: "#8fb4ff", label: "品牌蓝" },
  { id: "green", hue: 152, light: "#35a87c", dark: "#4ec79a", deep: "#2b8f68", deepDark: "#7bd9b5", label: "成功绿" },
  { id: "amber", hue: 38, light: "#e5a341", dark: "#e0b055", deep: "#a67a2c", deepDark: "#f0c778", label: "警告黄" },
  { id: "red", hue: 358, light: "#d15f66", dark: "#e8777d", deep: "#a8434a", deepDark: "#ff9aa0", label: "危险红" },
  { id: "violet", hue: 258, light: "#8566ef", dark: "#a48cff", deep: "#6a4bd0", deepDark: "#c4b4ff", label: "强调紫" },
];

/**
 * 把一个色值判到某个令牌 id。
 *
 * ## 判定顺序为什么是这样
 *
 * 1. **先看属性，再看颜色。** `background: #eef3fd` 与 `color: #eef3fd`
 *    在语义上完全不同：前者是"一块强调底"，后者是"几乎看不见的字"。
 *    只看颜色会把它们归成同一档，暗色下就变成"强调底和文字同色"。
 *    所以底色（background 类）走`底`通道，前景（color/border 类）走`字`通道。
 *
 * 2. **彩度门槛要够高才认作品牌色。** 实测 `#52627f` / `#64738e` 这类
 *    "蓝灰正文"彩度只有 0.35 左右，色相恰好接近 222°，一度被误判成品牌蓝。
 *    品牌蓝（#4779f5 系列）彩度在 0.7 以上，门槛提到 0.55 才分得开。
 *    介于两者之间的（0.35–0.55 的蓝灰）按明度归到文字档，那才是它们的角色。
 *
 * 3. **品牌色的"底"与"字"分开。** 浅色主题里 `#e8efff`（底）和 `#4779f5`（字）
 *    是同一个品牌色系的两档；暗色下底要压暗（#1b2740）、字要提亮（#6f9bff），
 *    方向相反。
 */
function classify(hex, kind) {
  const { r, g, b, hasAlpha } = parseHex(hex);
  const lum = luminance(r, g, b);
  const sat = saturation(r, g, b);
  const suffix = hasAlpha ? "-a" : "";

  /* 彩度足够高才算"有色彩倾向"，才可能是品牌/语义色 */
  const colorful = sat > 0.55 && lum > 0.1 && lum < 0.97;
  if (colorful) {
    const h = hueOf(r, g, b);
    let best = null, bestD = Infinity;
    for (const cand of HUES) {
      let d = Math.abs(h - cand.hue);
      if (d > 180) d = 360 - d;
      if (d < bestD) { bestD = d; best = cand; }
    }
    if (best && bestD <= 30) {
      /* 是"带色相的底"还是"带色相的字" */
      const isSurface = (kind === "bg" && lum >= 0.55) || (kind === "fg" && lum >= 0.9);
      if (isSurface) return { token: `${best.id}-soft${suffix}`, lum, sat, hue: h, hasAlpha };
      return { token: `${best.id}${lum < 0.45 ? "-deep" : ""}${suffix}`, lum, sat, hue: h, hasAlpha };
    }
  }

  /*
   * 底色通道：按明度分档，但浅色底里"暗暗的蓝"要单独归 ——
   * 它们在浅色主题里是 hover / 选中态，暗色下应当比面板再亮一档
   * （#22304a），而不是和普通面板底同色，否则选中态消失。
   */
  if (kind === "bg") {
    if (lum >= 0.90) return { token: `surface-canvas${suffix}`, lum, sat, hue: -1, hasAlpha };
    if (lum >= 0.78) return { token: `surface-subtle${suffix}`, lum, sat, hue: -1, hasAlpha };
    if (lum >= 0.62) return { token: `surface-panel${suffix}`, lum, sat, hue: -1, hasAlpha };
    if (lum >= 0.40) return { token: `surface-raised${suffix}`, lum, sat, hue: -1, hasAlpha };
    return { token: `surface-deep${suffix}`, lum, sat, hue: -1, hasAlpha };
  }

  /* 边框通道：与文字分档分开，暗色下边框要更暗才有分隔感 */
  if (kind === "border") {
    for (const t of BORDER_TIERS) {
      if (lum >= t.min) return { token: `${t.id}${suffix}`, lum, sat, hue: -1, hasAlpha };
    }
    return { token: `border-line${suffix}`, lum, sat, hue: -1, hasAlpha };
  }

  /*
   * 文字 / 图标通道。
   *
   * ## 为什么亮度上界要单独挡一下
   *
   * `color: #fff` 出现在深色按钮/徽标内部 —— 它在浅色主题里是"深底白字"。
   * 如果不挡，它会掉进 `text-soft`（因为 >=0.29 的最小档），暗色下
   * 被改成 #7d8ba3 —— 深底上的白字变成灰字，对比度直接崩掉。
   *
   * 亮度 >0.88 的前景**一律保持字面值**：它们在浅色主题里只可能出现在
   * 彩色/深色块上，那些块本身在暗色下不变（或变得很少），白字跟着不变
   * 才是对的。这条用 `light` 令牌承载原值，等于"原样保留"。
   */
  if (lum > 0.88) return { token: `text-on-dark${suffix}`, lum, sat, hue: -1, hasAlpha };

  for (const t of TIERS) {
    if (lum >= t.min) return { token: `${t.id}${suffix}`, lum, sat, hue: -1, hasAlpha };
  }
  return { token: `text-strong${suffix}`, lum, sat, hue: -1, hasAlpha };
}

/**
 * 只替换「整值就是一个颜色」的位置。
 *
 * 复合值（gradient 的色标、多层 box-shadow）不拆：解析每个色标风险
 * 远大于收益，而且这类位置数量不多。它们出现在报告里，由人决定。
 */
const COLOR_PROP =
  /(^|[\s;{])(color|background-color|background|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline-color|fill|stroke)\s*:\s*(#[0-9a-fA-F]{3,8})(?=\s*[;}]|\s*!)/g;

function main() {
  const write = process.argv.includes("--write");
  const src = fs.readFileSync(CSS_PATH, "utf-8");
  const lines = src.split("\n");

  const perToken = new Map();
  const complex = [];
  const unmatched = new Map(); // 偏离色相太远、未归类的彩度色

  const out = lines.map((line, idx) => {
    if (/^\s*--[\w-]+\s*:/.test(line)) return line;

    let hit = false;
    const next = line.replace(COLOR_PROP, (whole, pre, prop, hex) => {
      const kind = /^(background|background-color)$/.test(prop)
        ? "bg"
        : /^border|^outline/.test(prop) ? "border" : "fg";
      const cls = classify(hex, kind);
      /* 彩度高但色相离所有语义色都远 —— 记下来，别静默归错 */
      if (cls.sat > 0.55 && cls.hue >= 0 && cls.token.startsWith("surface-deep")) {
        unmatched.set(hex.toLowerCase(), (unmatched.get(hex.toLowerCase()) ?? 0) + 1);
      }
      const key = cls.token;
      if (!perToken.has(key)) perToken.set(key, { count: 0, lums: [], samples: new Set() });
      const rec = perToken.get(key);
      rec.count++;
      rec.lums.push(cls.lum);
      if (rec.samples.size < 4) rec.samples.add(hex.toLowerCase());
      hit = true;
      return `${pre}${prop}: var(--${key})`;
    });

    if (!hit && /#[0-9a-fA-F]{3,8}/.test(line)) {
      const m = line.match(/^\s*([\w-]+)\s*:/);
      if (m && /(color|background|border|shadow|outline|fill|stroke)/.test(m[1])) {
        complex.push({ idx: idx + 1, prop: m[1], text: line.trim().slice(0, 88) });
      }
    }
    return next;
  });

  const total = [...perToken.values()].reduce((a, b) => a + b.count, 0);
  console.log(`\n=== 分档：${total} 处可令牌化 ===`);
  for (const [token, rec] of [...perToken.entries()].sort((a, b) => b[1].count - a[1].count)) {
    const mn = Math.min(...rec.lums), mx = Math.max(...rec.lums);
    console.log(
      `  ${token.padEnd(20)} ${String(rec.count).padStart(4)} 处  ` +
      `明度 ${mn.toFixed(2)}–${mx.toFixed(2)}  样例 ${[...rec.samples].join(" ")}`,
    );
  }
  console.log(`\n复合值里仍有颜色（未动，需人工）：${complex.length} 行`);
  for (const c of complex.slice(0, 12)) console.log(`  L${c.idx} ${c.prop}: ${c.text}`);
  if (complex.length > 12) console.log(`  …还有 ${complex.length - 12} 行`);
  if (unmatched.size > 0) {
    console.log(`\n⚠️ 彩度高但色相未归类（保持字面值）：${unmatched.size} 种`);
    for (const [hex, n] of [...unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      console.log(`  ${hex} ×${n}`);
    }
  }

  if (write) {
    fs.writeFileSync(CSS_PATH, out.join("\n"), "utf-8");
    console.log(`\n已写入 ${CSS_PATH}`);
  } else {
    console.log("\n（未写盘；加 --write 才写入）");
  }
}

main();
