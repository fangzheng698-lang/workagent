/**
 * 主进程证据链门禁 —— 一次 `tool_execution_end` 只落一行 trace，且工具
 * 没执行过就不落、耗时只认 SDK 的 durationMs。
 *
 * ## 修的是什么
 *
 * 审批拒绝 / 路径守卫 / 输出截断 / 中止这些路径下，SDK 按
 * 契约仍会补发 `tool_execution_end`（渲染层靠它把「正在执行」收敛成终态），
 * 但工具根本没跑。旧实现拿 `Date.now() - tool_execution_start` 自算耗时，
 * 于是漫长的审批等待被记成「工具跑了 N 秒」，未执行的调用还在
 * `traceCountsByTool` 里算成一次；叠加 `onEvent` 与 `pi.on` 两处各写一行，
 * 一次被拦最多 3 行 trace。
 *
 * 判据：`pi-agent-core` 的 `emitToolExecutionEnd` 只在
 * `finalized.durationMs !== undefined` 时带该字段，而 durationMs 由
 * `executePreparedToolCall` 的 monotonic clock 给出 —— **只有真跑过才有**。
 * 所以 `durationMs` 缺失 = 未执行。这里既验纯逻辑（真源码 import），也验
 * 主进程接线和 SDK 契约，SDK 升级改了契约会立刻红。
 *
 * 运行：node scripts/verify-block-trace.mjs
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

/* ── 转译真源码 ── */
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-block-trace-"));
const out = path.join(tmpDir, "tool-end-trace.mjs");
execFileSync(
  esbuildBin,
  [path.resolve("electron/core/tool-end-trace.ts"), "--bundle", "--format=esm", `--outfile=${out}`],
  { stdio: "pipe" },
);
const { SLOW_TOOL_MS, sdkDurationMs, toolEndTrace, slowToolSample, traceResultPayload, normalizeToolResult, MAX_TRACE_RESULT_CHARS } =
  await import(pathToFileURL(out).href);

const piSrc = fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8");
const piCode = piSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const sdkSrc = fs.readFileSync(
  path.resolve("node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js"),
  "utf8",
);

/* ══════════ ① 纯逻辑：执行过 / 没执行过 ══════════ */

check("★ 未执行（无 durationMs）→ 不落 tool trace（审批拒绝的核心）", () => {
  for (const durationMs of [undefined, null]) {
    assert.equal(toolEndTrace({
      durationMs, isError: true, toolName: "bash", requested: "python check.py",
    }), null, `durationMs=${String(durationMs)} 不该落记录`);
  }
});

check("★ 真的执行过 → 落唯一一行，耗时取 SDK 值而非自算", () => {
  const row = toolEndTrace({ durationMs: 120, toolName: "read", requested: "a.md" });
  assert.ok(row, "执行过就该落一行");
  assert.equal(row.type, "tool");
  assert.equal(row.tool, "read");
  assert.equal(row.requested, "a.md");
  assert.equal(row.ok, true);
  assert.equal(row.durationMs, 120, "必须原样采用 SDK 的 durationMs");
  assert.equal(row.reason, undefined, "又快又成功的不写诊断文案（trace 不变成噪音）");
});

check("瞬间完成（durationMs=0）也要落一行（0 是有效耗时，不是缺失）", () => {
  assert.ok(toolEndTrace({ durationMs: 0, toolName: "ls" }));
  assert.equal(sdkDurationMs(0), 0);
});

check("执行失败（有 durationMs + isError）→ 落一行且写明失败", () => {
  const row = toolEndTrace({ durationMs: 80, isError: true, toolName: "bash", requested: "npm run build" });
  assert.ok(row);
  assert.equal(row.ok, false);
  assert.equal(row.durationMs, 80);
  assert.match(row.reason, /失败.*0\.1s/);
});

check("★ 慢工具：reason 带真实耗时，且计入 slowToolStats 取样", () => {
  const row = toolEndTrace({ durationMs: 6500, toolName: "browser", requested: "open" });
  assert.match(row.reason, /完成.*6\.5s/);
  assert.equal(slowToolSample(6500), 6500);
});

check("脏 durationMs 一律当未执行（判据不能被绕过）", () => {
  for (const v of [NaN, Infinity, -1, -0.5, "5000", {}, true]) {
    assert.equal(sdkDurationMs(v), null, `${String(v)} 不该被当成有效耗时`);
    assert.equal(toolEndTrace({ durationMs: v, toolName: "bash" }), null);
  }
});

check("慢工具取样边界：≤5s 不计，>5s 才计，未执行不计", () => {
  assert.equal(SLOW_TOOL_MS, 5000);
  assert.equal(slowToolSample(5000), null);
  assert.equal(slowToolSample(5001), 5001);
  assert.equal(slowToolSample(undefined), null, "审批等待绝不能混进慢工具统计");
  assert.equal(slowToolSample(NaN), null);
});

check("★ 一次被拦的完整证据链只有 1 行（旧实现是 3 行）", () => {
  const rows = [{ type: "blocked", tool: "bash", requested: "python check.py", blocked: true }];
  const t = toolEndTrace({ durationMs: undefined, isError: true, toolName: "bash", requested: "python check.py" });
  if (t) rows.push(t);
  assert.equal(rows.length, 1, `实际 ${rows.length} 行：${JSON.stringify(rows.map((r) => r.type))}`);
  assert.equal(rows[0].type, "blocked");
  assert.ok(!("durationMs" in rows[0]), "被拦记录不该带工具耗时");
});

check("正常执行仍恰好 1 行（去重不能把正常路径也吞掉）", () => {
  const rows = [];
  const t = toolEndTrace({ durationMs: 42, toolName: "read", requested: "a.md" });
  if (t) rows.push(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].durationMs, 42);
});

/* ══════════ ② SDK 契约（判据不能靠猜，升级改契约要报警） ══════════ */

check("★ SDK 的 emitToolExecutionEnd 只在 durationMs 存在时带该字段", () => {
  const start = sdkSrc.indexOf("async function emitToolExecutionEnd");
  assert.ok(start > 0, "找不到 emitToolExecutionEnd");
  const fn = sdkSrc.slice(start, start + 500);
  assert.match(fn, /finalized\.durationMs === undefined \? \{\} : \{ durationMs: finalized\.durationMs \}/);
});

check("★ 只有执行过工具的 finalized 才带 durationMs", () => {
  assert.match(sdkSrc, /durationMs: executed\.durationMs/,
    "finalizeExecutedToolCall 应把执行耗时传下去");
  const immediate = sdkSrc.slice(
    sdkSrc.indexOf('preparation.kind === "immediate"'),
    sdkSrc.indexOf('preparation.kind === "immediate"') + 260,
  );
  assert.ok(immediate.length > 0, "找不到 block / immediate 路径");
  assert.ok(!/durationMs/.test(immediate), "未执行路径的 finalized 不该带 durationMs");
});

check("SDK 执行路径成功与异常都给 durationMs（monotonic clock）", () => {
  const hits = sdkSrc.match(/const durationMs = elapsed\(\);/g) ?? [];
  assert.ok(hits.length >= 2, `成功/异常两处都该计时，实际 ${hits.length}`);
});

/* ══════════ ③ 主进程接线 ══════════ */

check("★ onEvent 用 toolEndTrace 决定落不落（不再自己拼 trace）", () => {
  assert.match(piCode, /const trace = toolEndTrace\(\{/);
  assert.match(piCode, /if \(trace\) this\.appendTrace\(trace\)/);
});

check("★ durationMs 来自事件本身，不是墙钟自算", () => {
  assert.match(piCode, /durationMs: \(e as \{ durationMs\?: unknown \}\)\.durationMs/);
  assert.ok(!/callStartedAt/.test(piCode), "旧的墙钟起点 Map 必须彻底移除，否则早晚又拿它算耗时");
  /* 只在 end 分支里禁自算：文件别处（shell 执行等）自有它们的墙钟计时。 */
  const start = piCode.indexOf('case "tool_execution_end"');
  const branch = piCode.slice(start, piCode.indexOf('case "', start + 10));
  assert.ok(!/Date\.now\(\) - started|Date\.now\(\) - this\.call/.test(branch),
    "end 分支不许再拿墙钟差值当工具耗时");
});

check("★ 独立 pi.on 监听只做 slowToolStats，不再写第二条 trace", () => {
  const start = piCode.indexOf('pi.on("tool_execution_end"');
  assert.ok(start > 0, "找不到诊断监听");
  /* 截到监听函数自己的收尾（6 空格缩进的 `});`），别把相邻 session_start 监听算进来。 */
  const end = piCode.indexOf("\n      });", start);
  assert.ok(end > start, "找不到诊断监听的收尾");
  const listener = piCode.slice(start, end);
  assert.match(listener, /slowToolSample\(event\.durationMs\)/);
  assert.match(listener, /this\.slowToolStats\.set/);
  assert.ok(!/appendTrace/.test(listener), "诊断监听再写 trace 就又是两行");
});

check("★ 一次 end 事件在 onEvent 分支里只可能落一行 tool trace", () => {
  const start = piCode.indexOf('case "tool_execution_end"');
  const next = piCode.indexOf('case "', start + 10);
  const branch = piCode.slice(start, next);
  assert.ok(start > 0 && next > start, "找不到 onEvent 分支边界");
  const writes = branch.match(/appendTrace\(/g) ?? [];
  assert.equal(writes.length, 1, `end 分支里应只有 1 处 appendTrace，实际 ${writes.length}`);
});

check("★ tool-end 事件照发（渲染层收敛不依赖 trace）", () => {
  const start = piCode.indexOf('case "tool_execution_end"');
  const branch = piCode.slice(start, piCode.indexOf('case "', start + 10));
  assert.match(branch, /type: "tool-end"/);
  assert.ok(branch.indexOf('type: "tool-end"') < branch.indexOf("toolEndTrace("),
    "UI 终态事件必须在 trace 判定之前发出");
});

check("审批拒绝分支仍保留 blocked 记录（不落 tool trace 不等于不留痕）", () => {
  const at = piSrc.indexOf("this.emit({ type: \"shell-blocked\", tool, command: cmd, reason });");
  assert.ok(at > 0, "找不到审批拒绝分支");
  assert.match(piSrc.slice(at, at + 400), /type: "blocked"/);
});

check("策略模块导出三个纯函数供主进程与门禁共用", () => {
  assert.equal(typeof sdkDurationMs, "function");
  assert.equal(typeof toolEndTrace, "function");
  assert.equal(typeof slowToolSample, "function");
});

/* ══════════ ④ 结果载荷（训练/重放三元组的 result 一侧） ══════════ */

check("★ 执行过 + 有结果 → 载荷全落（string 形态）", () => {
  const row = toolEndTrace({ durationMs: 100, toolName: "bash", requested: "ls", result: "file1\nfile2" });
  assert.equal(row.result, "file1\nfile2");
  assert.equal(row.resultChars, 11);
  assert.equal(row.resultTruncated, false, "未超限不许带截断标记");
});

check("★ SDK 对象形态 {content} / content 数组 / {stdout} 都能规范化", () => {
  assert.equal(normalizeToolResult({ content: "abc" }), "abc");
  assert.equal(normalizeToolResult({ content: [{ text: "a" }, { text: "b" }] }), "ab");
  assert.equal(normalizeToolResult({ stdout: "out" }), "out");
  const row = toolEndTrace({ durationMs: 50, toolName: "edit", result: { content: [{ text: "done" }] } });
  assert.equal(row.result, "done");
  assert.equal(row.resultChars, 4);
});

check("★ 超上限截断：result 是截断文本，resultChars 是截断前长度，标记如实", () => {
  assert.equal(MAX_TRACE_RESULT_CHARS, 4000);
  const long = "x".repeat(4001);
  const p = traceResultPayload(long);
  assert.equal(p.result.length, 4000);
  assert.equal(p.resultChars, 4001, "长度必须是截断前的真实长度");
  assert.equal(p.resultTruncated, true);
  const row = toolEndTrace({ durationMs: 10, toolName: "read", requested: "big.log", result: long });
  assert.equal(row.resultTruncated, true);
  assert.equal(row.resultChars, 4001);
});

check("空结果 / 未知形态 → 不落载荷字段（记录保持纯元数据）", () => {
  for (const raw of [undefined, null, "", 42, {}, { content: "" }, { unknown: true }]) {
    const row = toolEndTrace({ durationMs: 10, toolName: "bash", result: raw });
    assert.ok(row, "执行过就该落行");
    assert.equal(row.result, undefined, `raw=${JSON.stringify(raw)} 不该落载荷`);
    assert.equal(row.resultChars, undefined);
    assert.equal(row.resultTruncated, undefined);
  }
  assert.equal(traceResultPayload(""), null);
  assert.equal(traceResultPayload(null), null);
});

check("★ 失败执行也落结果文本（报错正文正是训练要的负样本信号）", () => {
  const row = toolEndTrace({ durationMs: 80, isError: true, toolName: "bash", requested: "npm test", result: { stdout: "FAIL 3 tests" } });
  assert.equal(row.ok, false);
  assert.equal(row.result, "FAIL 3 tests");
});

check("★ 未执行（无 durationMs）即使带结果也不落行（审批等待不是工具输出）", () => {
  const row = toolEndTrace({ durationMs: undefined, isError: true, toolName: "bash", result: "never ran" });
  assert.equal(row, null);
});

check("主进程接线：raw 传入 toolEndTrace，TraceRecord 声明载荷字段", () => {
  assert.match(piCode, /result: raw,/);
  assert.match(piSrc, /result\?: string/);
  assert.match(piSrc, /resultChars\?: number/);
  assert.match(piSrc, /resultTruncated\?: boolean/);
});

check("载荷模块导出三个纯符号供门禁复用", () => {
  assert.equal(typeof traceResultPayload, "function");
  assert.equal(typeof normalizeToolResult, "function");
  assert.equal(typeof MAX_TRACE_RESULT_CHARS, "number");
});

/* ── 收尾 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
