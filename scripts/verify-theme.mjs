/**
 * 主题三档门禁。
 *
 * ## 断言什么
 *
 *   A. **六种组合**：三档 × 系统深/浅，`resolveTheme` 必须给出确定结果。
 *      这是唯一"用户能直接感受到"的契约 —— 选了浅色但系统深色时必须是浅色。
 *
 *   B. **DOM 契约**：`applyTheme` 写的是 `data-theme` 属性，且 `auto` 档
 *      **移除属性**而不是写 `data-theme="auto"`。CSS 侧靠属性存在与否区分
 *      "跟随系统"，写成 auto 会让这条规则失效。
 *
 *   C. **CSS 两处暗色值逐字段相等**：显式深色块与 `prefers-color-scheme`
 *      媒体查询里的值必须完全一致。这两块是故意重复的（选择器不同），
 *      重复就有漂移风险 —— 漂移的症状是"手动选深色和跟随系统的深色不一样"，
 *      用户根本不会想到来报这个 bug。
 *
 *   D. **令牌闭环**：样式表里每个 `var(--x)` 都有定义。漏一个的症状是
 *      该属性失效（浏览器丢弃整条声明），而不会报错。
 *
 *   E. **没有残留的纯白底**：暗色下最刺眼的就是漏改的白底。断言
 *      `background:... #fff` 这类字面量不存在（color-mix 里也不允许）。
 *
 *   F. **首屏顺序**：`main.tsx` 里 `initTheme()` 必须在 `createRoot` 之前调用，
 *      否则暗色用户会看到一帧闪白。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-theme-"));
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
function bundle(entry, outName) {
  const out = path.join(tmpDir, outName);
  execFileSync(esbuildBin, [path.resolve(entry), "--format=esm", "--platform=node", `--outfile=${out}`, "--bundle"], { stdio: "pipe" });
  return pathToFileURL(out).href;
}

const theme = await import(bundle("src/theme.ts", "theme.mjs"));
const { resolveTheme, applyTheme, normalizeThemeMode, readThemeMode, THEME_MODES, THEME_LABEL, DEFAULT_THEME, THEME_STORAGE_KEY } = theme;

/* ══════════════════════════════════════════════════════════
 * A. 六种组合
 * ══════════════════════════════════════════════════════════ */
console.log("── A. 三档 × 系统偏好的六种组合 ──");

{
  const expect = {
    "auto|true": "dark",
    "auto|false": "light",
    "light|true": "light",
    "light|false": "light",
    "dark|true": "dark",
    "dark|false": "dark",
  };
  for (const [k, want] of Object.entries(expect)) {
    const [mode, sys] = k.split("|");
    const got = resolveTheme(mode, sys === "true");
    check(`${mode} × 系统${sys === "true" ? "深" : "浅"} → ${want}`, got === want, `实际 ${got}`);
  }
  check("默认档是 auto", DEFAULT_THEME === "auto");
  check("三档各有文案", THEME_MODES.every((m) => typeof THEME_LABEL[m] === "string" && THEME_LABEL[m]));
}

/* ══════════════════════════════════════════════════════════
 * B. DOM 契约
 * ══════════════════════════════════════════════════════════ */
console.log("── B. data-theme 的写法 ──");

{
  const mkRoot = () => ({ dataset: {} });
  let root = mkRoot();
  applyTheme("dark", root);
  check("dark → data-theme=dark", root.dataset.theme === "dark");
  root = mkRoot();
  applyTheme("light", root);
  check("light → data-theme=light", root.dataset.theme === "light");
  root = mkRoot();
  applyTheme("auto", root);
  check("auto → 属性被移除（不是写 auto）", !("theme" in root.dataset), `实际 ${JSON.stringify(root.dataset)}`);

  /* 从 dark 切回 auto 必须真的删掉属性 */
  root = mkRoot();
  applyTheme("dark", root);
  applyTheme("auto", root);
  check("dark → auto 会删掉已有属性", !("theme" in root.dataset));

  /* 脏值归一 */
  for (const dirty of ["", "AUTO", "sepia", null, 42, undefined]) {
    check(`脏值 ${JSON.stringify(dirty)} 归一为 auto`, normalizeThemeMode(dirty) === "auto");
  }
}

/* ══════════════════════════════════════════════════════════
 * C. CSS 两处暗色值逐字段相等
 * ══════════════════════════════════════════════════════════ */
console.log("── C. 显式深色块 与 媒体查询块 的色值一致 ──");

const css = fs.readFileSync(path.resolve("src/styles.css"), "utf-8");

/** 抽取一个 CSS 块内所有 `--x: #hex;` 定义。 */
function tokensIn(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/g)) {
    out[m[1]] = m[2].toLowerCase();
  }
  return out;
}

function blockOf(startMarker) {
  const i = css.indexOf(startMarker);
  if (i < 0) return null;
  const open = css.indexOf("{", i);
  let depth = 0;
  for (let p = open; p < css.length; p++) {
    if (css[p] === "{") depth++;
    else if (css[p] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, p);
    }
  }
  return null;
}

{
  const darkBlock = blockOf('html[data-theme="dark"]');
  check("找到 html[data-theme=\"dark\"] 块", darkBlock !== null);

  const mediaStart = css.indexOf("@media (prefers-color-scheme: dark)");
  check("找到 prefers-color-scheme 媒体查询", mediaStart >= 0);
  /* 媒体查询里嵌套了 html:not(...) 块，取最内层 */
  const mediaBlock = mediaStart >= 0
    ? blockOf('html:not([data-theme="light"]):not([data-theme="dark"])')
    : null;
  check("找到媒体查询内的跟随系统块", mediaBlock !== null);

  if (darkBlock && mediaBlock) {
    const a = tokensIn(darkBlock);
    const b = tokensIn(mediaBlock);
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    check("两块定义的令牌集合相同", keysA.join(",") === keysB.join(","),
      `仅显式块：${keysA.filter((k) => !b[k]).join(",")}；仅媒体块：${keysB.filter((k) => !a[k]).join(",")}`);
    const diff = keysA.filter((k) => b[k] && a[k] !== b[k]);
    check("同名令牌的色值全部相等", diff.length === 0,
      diff.map((k) => `${k}: 显式=${a[k]} 媒体=${b[k]}`).join("; "));
    check("暗色块覆盖了足够多的令牌（≥20）", keysA.length >= 20, `实际 ${keysA.length}`);

    /* 暗色下画布必须真的变暗 */
    const canvas = a["--surface-canvas"];
    check("暗色画布不是浅色", canvas && canvas !== "#ffffff" && canvas !== "#fff", `实际 ${canvas}`);
    /* 暗色下主文字必须真的变亮 */
    const strong = a["--text-strong"];
    check("暗色主文字不是深色", strong && strong !== "#1c2b45", `实际 ${strong}`);
  }
}

/* ══════════════════════════════════════════════════════════
 * D. 令牌闭环
 * ══════════════════════════════════════════════════════════ */
console.log("── D. 每个 var(--x) 都有定义 ──");

{
  const used = new Set([...css.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1]));
  const defined = new Set([...css.matchAll(/^\s*--([\w-]+)\s*:/gm)].map((m) => m[1]));
  const missing = [...used].filter((u) => !defined.has(u));
  check(`无未定义令牌（使用 ${used.size} 种 / 定义 ${defined.size} 个）`, missing.length === 0,
    missing.join(", "));
}

/* ══════════════════════════════════════════════════════════
 * E. 没有残留的纯白底
 * ══════════════════════════════════════════════════════════ */
console.log("── E. 暗色下不会出现漏改的白底 ──");

{
  /*
   * background 属性里直接写 #fff / #ffffff。
   *
   * 注意要排除「本来就是深色块」的场景（那些位置白底是故意的），
   * 但当前样式表里已经没有这类写法，所以先按"一处都不许有"来断言 ——
   * 将来若真需要，应该在断言里显式加白名单而不是放宽规则。
   */
  const literalWhite = [...css.matchAll(/background(?:-color)?\s*:\s*([^;{}]*)/g)]
    .map((m) => m[1].trim())
    .filter((v) => /#(fff|ffffff)\b/i.test(v));
  /* color-mix 里混白同样会让暗色发灰 */
  const mixWhite = [...css.matchAll(/color-mix\([^)]*#(fff|ffffff)\b[^)]*\)/gi)].map((m) => m[0]);
  check("没有 background: #fff 字面量", literalWhite.length === 0, literalWhite.slice(0, 3).join(" | "));
  check("没有 color-mix 混入纯白", mixWhite.length === 0, mixWhite.slice(0, 3).join(" | "));
}

/* ══════════════════════════════════════════════════════════
 * F. 首屏顺序
 * ══════════════════════════════════════════════════════════ */
console.log("── F. main.tsx 的首屏应用顺序 ──");

{
  const main = fs.readFileSync(path.resolve("src/main.tsx"), "utf-8");
  const iTheme = main.indexOf("initTheme()");
  const iRoot = main.indexOf("createRoot(");
  check("main.tsx 调用了 initTheme()", iTheme > 0);
  check("initTheme() 在 createRoot 之前", iTheme > 0 && iRoot > 0 && iTheme < iRoot,
    `initTheme@${iTheme} createRoot@${iRoot}`);
  check("主题在字号之前应用", iTheme < main.indexOf("initFontSize()") || main.indexOf("initFontSize()") < 0);

  /* 设置页必须真的把这三档渲染出来，否则门禁通过但用户看不到开关 */
  const settings = fs.readFileSync(path.resolve("src/pages/SettingsPage.tsx"), "utf-8");
  check("设置页渲染了 ThemeRow", settings.includes("<ThemeRow />"));
  check("设置页导入了三档常量", settings.includes("THEME_MODES") && settings.includes("THEME_LABEL"));
}

/* 存储键不许悄悄改名（老用户的主题偏好会丢） */
check("存储键是 cortex:theme", THEME_STORAGE_KEY === "cortex:theme");

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
