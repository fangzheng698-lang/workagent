/**
 * 门禁：完成度检查 / 隔离审计是限时提示，不是常驻对话内容。
 *
 * 覆盖两层，任何一层断了都不算绿：
 *   1. 停留判定（真跑 src/diagnostic-note.ts）
 *   2. 渲染接线（ChatPage 用同一套 TTL，到点不再画那两条）
 *
 * 源码级断言一律先 stripComments —— 注释里写了同名符号会让断言恒真。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const SRC = "src/diagnostic-note.ts";
const source = readFileSync(SRC, "utf8");

async function loadModule(contents) {
  const out = `/tmp/verify-diagnostic-note-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`;
  await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "diagnostic-note.ts", loader: "ts" },
    bundle: true, format: "esm", outfile: out, logLevel: "silent",
  });
  const mod = await import(`file://${out}?t=${Date.now()}`);
  rmSync(out, { force: true });
  return mod;
}

const mod = await loadModule(source);
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const chat = strip(readFileSync("src/pages/ChatPage.tsx", "utf8"));

await test("3 分钟内还在，到点就收", () => {
  assert.equal(mod.DIAGNOSTIC_NOTE_MS, 3 * 60 * 1000);
  const at = 1_000_000;
  assert.equal(mod.diagnosticExpired(at, at + mod.DIAGNOSTIC_NOTE_MS - 1), false);
  assert.equal(mod.diagnosticExpired(at, at + mod.DIAGNOSTIC_NOTE_MS), true);
  assert.equal(mod.diagnosticExpired(at, at - 1), false, "时钟回拨不能立刻收掉");
  assert.equal(mod.diagnosticExpired(Number.NaN, at), false, "坏时间不能把条永久藏起来");
});

await test("内容不变不重置计时，内容变了才重新计", () => {
  const a = mod.diagnosticFingerprint(["fail", "缺证据", "r1"]);
  const b = mod.diagnosticFingerprint(["fail", "缺证据", "r1"]);
  const c = mod.diagnosticFingerprint(["fail", "另一项", "r1"]);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

await test("变异：TTL 改成 0 必须被门禁抓住", async () => {
  const broken = await loadModule(source.replace("3 * 60 * 1000", "0"));
  assert.notEqual(broken.DIAGNOSTIC_NOTE_MS, 3 * 60 * 1000);
});

await test("ChatPage 两条诊断条都走同一套限时，展开不另起一条常驻", () => {
  assert.match(chat, /DIAGNOSTIC_NOTE_MS/);
  assert.match(chat, /diagnosticExpired/);
  assert.match(chat, /diagnosticFingerprint/);
  /* 渲染点必须被可见性包住，不能再无条件画。 */
  assert.match(chat, /showGate\s*\?/);
  assert.match(chat, /showBypass\s*&&/);
  assert.match(chat, /<GateNote/);
  assert.match(chat, /<BypassNote/);
  /* 展开只是本地状态，不能把计时清掉或改成永不消失。 */
  assert.doesNotMatch(chat, /setOpen[\s\S]{0,80}setGateStamp/);
  assert.doesNotMatch(chat, /setOpen[\s\S]{0,80}setBypassStamp/);
});
