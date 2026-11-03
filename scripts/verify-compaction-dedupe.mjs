/**
 * 两次压缩开始只留一条进行中的分界。
 *
 * 截图里两条「上下文压缩中（手动）」完全一样。trace 显示 L2 在同一毫秒
 * 触发了两次，结束事件只改最后一条。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-compact-"));
const out = path.join(tmp, "c.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/compaction.ts"), "--format=esm", "--platform=browser", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });
const { applyCompactionEvent, hideStaleRunningCompaction } = await import(pathToFileURL(out).href);

let n = 0;
const nextId = () => `c${++n}`;
const start = { phase: "start", text: "上下文压缩中（手动触发）…", at: 1 };
let blocks = applyCompactionEvent([], start, nextId);
blocks = applyCompactionEvent(blocks, { ...start, at: 2 }, nextId);
assert.equal(blocks.length, 1, "第二次开始不能再插一条");
/* 旧界面已经插了两条进行中。结束时必须都收掉，不能留一条转圈。 */
const stuck = [
  { id: "old-a", kind: "compaction", text: "上下文压缩中（手动触发）…", at: 1 },
  { id: "old-b", kind: "compaction", text: "上下文压缩中（手动触发）…", at: 2 },
];
blocks = applyCompactionEvent(stuck, {
  phase: "end",
  text: "上下文已压缩（手动触发）：104493 → 27903 tok",
  at: 3,
}, nextId);
assert.equal(blocks.length, 1);
assert.match(blocks[0].text, /已压缩/);
assert.equal(blocks.some((b) => /压缩中/.test(b.text) && !/未完成/.test(b.text)), false);

const shown = hideStaleRunningCompaction([
  { id: "run", kind: "compaction", text: "上下文压缩中（手动触发）…", at: 1 },
  { id: "done", kind: "compaction", text: "上下文已压缩（手动触发）：1 → 2 tok", at: 2 },
]);
assert.equal(shown.length, 1);
assert.match(shown[0].text, /已压缩/);

const rt = fs.readFileSync("electron/pi-runtime.ts", "utf8");
assert.match(rt, /if \(this\.compacting\) return false/);
assert.match(rt, /const ran = await this\.compact\(\)/);
console.log("压缩去重门禁通过");
