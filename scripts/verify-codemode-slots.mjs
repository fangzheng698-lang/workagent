/**
 * codemode 槽位计算门禁 —— 三处消费（session-spawn / 系统提示 / 门禁）
 * 必须来自同一个纯函数，防止各写一份后漂移。
 *
 * 真实源码经 esbuild bundle 后直接断言，与 verify-subagent 同款模式。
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
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-cmslots-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const outFile = path.join(tmp, "slots.mjs");
execFileSync(esbuildBin, [
  path.resolve("electron/core/codemode-slots.ts"),
  "--format=esm", "--platform=node", `--outfile=${outFile}`,
], { stdio: "pipe" });
const M = await import(pathToFileURL(outFile).href);

check("env 覆盖优先（正整数原样生效）", () => {
  assert.equal(M.codemodeWorkerSlots(16, "12"), 12);
  assert.equal(M.codemodeWorkerSlots(16, "1"), 1);
});

check("env 无效值回退核数自适应", () => {
  assert.equal(M.codemodeWorkerSlots(16, ""), 16);
  assert.equal(M.codemodeWorkerSlots(16, "abc"), 16);
  assert.equal(M.codemodeWorkerSlots(16, "0"), 16);
  assert.equal(M.codemodeWorkerSlots(16, "-3"), 16);
  assert.equal(M.codemodeWorkerSlots(16, "2.5"), 16);
});

check("核数自适应钳制在 8-32", () => {
  assert.equal(M.codemodeWorkerSlots(4, undefined), 8, "低核机器至少 8");
  assert.equal(M.codemodeWorkerSlots(8, undefined), 8);
  assert.equal(M.codemodeWorkerSlots(16, undefined), 16);
  assert.equal(M.codemodeWorkerSlots(64, undefined), 32, "高核机器至多 32");
  assert.equal(M.codemodeWorkerSlots(undefined, undefined), 8, "无核数信息兜底 8");
});

check("fromEnv 读真实环境变量", () => {
  const prev = process.env.PI_CODEMODE_MAX_WORKERS;
  try {
    process.env.PI_CODEMODE_MAX_WORKERS = "10";
    assert.equal(M.codemodeWorkerSlotsFromEnv(64), 10);
    delete process.env.PI_CODEMODE_MAX_WORKERS;
    assert.equal(M.codemodeWorkerSlotsFromEnv(64), 32);
  } finally {
    if (prev === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prev;
  }
});

check("session-spawn 与系统提示都来自同一函数（源码级锁定）", () => {
  const spawnSrc = fs.readFileSync(path.resolve("electron/session-spawn.ts"), "utf8");
  assert.ok(spawnSrc.includes("codemodeWorkerSlotsFromEnv(os.cpus()?.length)"),
    "session-spawn 应使用统一函数，不允许恢复内联魔法表达式");
  assert.ok(!/Math\.max\(8,\s*Math\.min\(32/.test(spawnSrc), "session-spawn 不应残留手写钳制逻辑");
  const rtSrc = fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8");
  assert.ok(rtSrc.includes("codemodeWorkerSlotsFromEnv()} 个槽位"),
    "系统提示应注入池大小");
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails === 0 ? "\ncodemode 槽位门禁通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
