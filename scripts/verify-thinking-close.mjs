/**
 * 思考段在下一段内容到来时收尾，不等整轮结束。
 *
 * 截图里两段都写着「正在思考」，中间已经有正文和工具调用。
 * 那是 turn-end 才标 done 的后果。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { console.log(`❌ ${label}\n   ${e.message}`); fails++; }
};

const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-think-"));
const out = path.join(tmp, "rt.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/usePiRuntime.ts"), "--format=esm", "--platform=browser", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });
const { closeOpenThinking } = await import(pathToFileURL(out).href);

const think = (id, text, done) => ({ id, kind: "thinking", text, done, at: 1 });
const text = (id) => ({ id, kind: "assistant", text: "正文", at: 2 });

check("正文到来时只收有字的思考段", () => {
  const next = closeOpenThinking([
    think("a", "先想清楚", false),
    think("b", "   ", false),
    text("c"),
  ]);
  assert.equal(next[0].done, true);
  assert.equal(next[1].done, false);
  assert.equal(next[2].kind, "assistant");
});

check("已经收尾的段不被重新打开", () => {
  const src = [think("a", "已结束", true)];
  assert.equal(closeOpenThinking(src), src);
});

check("没有进行中的思考时返回原数组", () => {
  const src = [text("c")];
  assert.equal(closeOpenThinking(src), src);
});

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const src = strip(fs.readFileSync("src/usePiRuntime.ts", "utf8"));
check("正文和工具开始都会收尾", () => {
  assert.match(src, /case "text":[\s\S]{0,400}closeOpenThinking\(prev\)/);
  assert.match(src, /case "tool-start":[\s\S]{0,400}closeOpenThinking\(prev\)/);
  assert.match(src, /case "thinking":[\s\S]{0,700}last\.kind === "thinking" && !last\.done/);
});

if (fails) process.exit(1);
console.log("\n思考段收尾门禁通过");
