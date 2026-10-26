/**
 * 输入历史门禁（2.2 输入历史 ↑/↓ 对应的纯逻辑）。
 *
 * `src/input-history.ts` 已实现「↑/↓ 调出之前发过的内容」，但此前**无门禁守护**。
 * 这套游标语义一旦改坏（如翻历史丢了自己的草稿、边界误判把正常移光标变成换内容），
 * 输入框会像"坏了"。本脚本用 esbuild 打包 TS 后真跑，锁死关键不变量。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-history-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const h = await import(pathToFileURL(build("src/input-history.ts", "history.mjs")).href);
const {
  MAX_HISTORY, pushHistory, goOlder, goNewer, atFirstLineStart, atLastLineEnd, resetCursor,
} = h;

/* ══════════════ ① 记历史：去重 + 前插 + 截断 ══════════════ */

check("★ MAX_HISTORY 为 100", () => {
  assert.equal(MAX_HISTORY, 100);
});

check("pushHistory 空内容不改变历史", () => {
  const r = pushHistory(["a"], "   ");
  assert.deepEqual(r, ["a"]);
});

check("pushHistory 与最新一条相同则不去重堆积", () => {
  const r = pushHistory(["a", "b"], "a");
  assert.deepEqual(r, ["a", "b"]);
});

check("pushHistory 新内容前插", () => {
  const r = pushHistory(["a", "b"], "c");
  assert.deepEqual(r, ["c", "a", "b"]);
});

check("pushHistory 超过上限截断到 100", () => {
  let hist = [];
  for (let i = 0; i < 150; i += 1) hist = pushHistory(hist, `m${i}`);
  assert.equal(hist.length, 100);
  assert.equal(hist[0], "m149");
});

/* ══════════════ ② 游标：↑ 取旧 / ↓ 取新，且不丢自己的草稿 ══════════════ */

check("goOlder 首次（pos -1→0）把当前输入存为草稿", () => {
  const r = goOlder(["a", "b"], { pos: -1, draft: "" }, "我正在写的");
  assert.equal(r.cursor.pos, 0);
  assert.equal(r.cursor.draft, "我正在写的");
  assert.equal(r.text, "a");
});

check("goOlder 越界返回 null（没有更早历史）", () => {
  const r = goOlder(["a"], { pos: 0, draft: "" }, "");
  assert.equal(r, null);
});

check("goNewer 回到 pos -1 时把草稿还回去", () => {
  const r = goNewer(["a"], { pos: 0, draft: "我正在写的" });
  assert.equal(r.cursor.pos, -1);
  assert.equal(r.text, "我正在写的");
});

check("goNewer pos < 0 返回 null", () => {
  assert.equal(goNewer(["a"], { pos: -1, draft: "" }), null);
});

check("连续 ↑ 两次再 ↓ 一次回到中间项", () => {
  let cur = { pos: -1, draft: "" };
  let curInput = "我的草稿";
  let text = "";
  const hist = ["a", "b", "c"];
  const s1 = goOlder(hist, cur, curInput); cur = s1.cursor; text = s1.text;
  assert.equal(text, "a");
  const s2 = goOlder(hist, cur, curInput); cur = s2.cursor; text = s2.text;
  assert.equal(text, "b");
  const s3 = goNewer(hist, cur); cur = s3.cursor; text = s3.text;
  assert.equal(text, "a");
});

/* ══════════════ ③ 边界判据：只在行首/行尾才接管 ↑/↓ ══════════════ */

check("atFirstLineStart：空串 / 第一行行首 → true；非行首/有换行 → false", () => {
  assert.equal(atFirstLineStart("", 0), true);
  assert.equal(atFirstLineStart("abc", 0), true);
  assert.equal(atFirstLineStart("abc\ndef", 0), true); // 多行，caret 在行首
  assert.equal(atFirstLineStart("abc", 3), false); // 单行末尾，before 非空白
  assert.equal(atFirstLineStart("abc\ndef", 2), false); // 中间
  assert.equal(atFirstLineStart("abc\ndef", 4), false); // 第二行行首，before 含换行
});

check("atLastLineEnd：最后一行行尾 → true；中间 → false", () => {
  assert.equal(atLastLineEnd("abc", 3), true);
  assert.equal(atLastLineEnd("abc\ndef", 7), true); // 末尾
  assert.equal(atLastLineEnd("abc\ndef", 3), false); // 第一行末尾但后面还有内容
  assert.equal(atLastLineEnd("abc\nde", 2), false); // 中间
});

check("resetCursor 回到 EMPTY_CURSOR", () => {
  assert.deepEqual(resetCursor(), { pos: -1, draft: "" });
});

console.log(`\n输入历史门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
