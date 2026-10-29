/**
 * `task` 工具的单测 —— 参数校验与边界。
 *
 * 不测真正的多智能体执行：那要调模型、耗时且不确定。这里钉死的是
 * **成本边界**（worker 数、预算上限）与**参数错误回给模型**这两类
 * 容易写错、且一旦写错就是真金白银的地方。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const out = path.join(os.tmpdir(), `task-tool-${process.pid}-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/cerebro/task-tool.ts"],
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "silent",
  platform: "node",
  /* 只用到类型，运行时不依赖 SDK */
  external: ["@earendil-works/pi-coding-agent"],
});
const {
  normalizeTaskArgs,
  buildTaskTool,
  TASK_MAX_WORKERS,
  TASK_MAX_BUDGET_MS,
  TASK_DEFAULT_BUDGET_MS,
} = await import(`file://${out}`);
fs.rmSync(out, { force: true });

/* ─────────────────── 参数校验 ─────────────────── */

test("参数：goal 必填且不能是空白", () => {
  assert.equal(normalizeTaskArgs({}).ok, false);
  assert.equal(normalizeTaskArgs({ goal: "   " }).ok, false);
  assert.equal(normalizeTaskArgs(null).ok, false);
});

test("参数：默认值", () => {
  const r = normalizeTaskArgs({ goal: "做点事" });
  assert.equal(r.ok, true);
  assert.equal(r.workerCount, TASK_MAX_WORKERS);
  assert.equal(r.budgetMs, TASK_DEFAULT_BUDGET_MS);
});

test("参数：workerCount 超上限被夹住而不是报错", () => {
  const r = normalizeTaskArgs({ goal: "x", workerCount: 99 });
  assert.equal(r.ok, true);
  assert.equal(r.workerCount, TASK_MAX_WORKERS);
});

test("参数：workerCount 非法值报错", () => {
  assert.equal(normalizeTaskArgs({ goal: "x", workerCount: 0 }).ok, false);
  assert.equal(normalizeTaskArgs({ goal: "x", workerCount: -3 }).ok, false);
  assert.equal(normalizeTaskArgs({ goal: "x", workerCount: "abc" }).ok, false);
});

test("参数：budgetMs 超上限被夹住", () => {
  const r = normalizeTaskArgs({ goal: "x", budgetMs: 99_999_999 });
  assert.equal(r.ok, true);
  assert.equal(r.budgetMs, TASK_MAX_BUDGET_MS);
});

test("参数：budgetMs 过小报错", () => {
  assert.equal(normalizeTaskArgs({ goal: "x", budgetMs: 10 }).ok, false);
});

test("参数：goal 过长报错（防止把整个上下文塞进来）", () => {
  assert.equal(normalizeTaskArgs({ goal: "x".repeat(8001) }).ok, false);
  assert.equal(normalizeTaskArgs({ goal: "x".repeat(8000) }).ok, true);
});

/* ─────────────────── 工具行为 ─────────────────── */

test("工具：参数错误时不调用执行体，把错误回给模型", async () => {
  let called = 0;
  const tool = buildTaskTool({
    run: async () => {
      called++;
      return { ok: true, summary: "", topology: null, parts: [], unfinished: [] };
    },
  });
  const r = await tool.execute("id1", { goal: "" });
  assert.equal(called, 0, "参数非法时不该真的去派子代理（那会烧钱）");
  const text = r.content[0].text;
  assert.match(text, /goal/);
  assert.equal(JSON.parse(text).ok, false);
});

test("工具：正常执行时把 details 映射成 parts", async () => {
  const tool = buildTaskTool({
    run: async () => ({
      ok: true,
      summary: "两件事都做完了",
      topology: "supervisor",
      parts: [{ title: "调研 A", ok: true }, { title: "调研 B", ok: false }],
      unfinished: [{ title: "调研 B", reason: "超时" }],
    }),
  });
  const r = await tool.execute("id2", { goal: "并行调研 A 和 B" });
  const payload = JSON.parse(r.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.topology, "supervisor");
  assert.equal(payload.parts.length, 2);
  assert.equal(payload.unfinished.length, 1);
  assert.match(payload.note, /未完成/);
});

test("工具：摘要过长被截断（不把 worker 全文灌回主上下文）", async () => {
  const tool = buildTaskTool({
    run: async () => ({
      ok: true,
      summary: "字".repeat(5000),
      topology: "pipeline",
      parts: [],
      unfinished: [],
    }),
  });
  const r = await tool.execute("id3", { goal: "x" });
  const payload = JSON.parse(r.content[0].text);
  assert.ok(payload.summary.length < 2200, `实际长度 ${payload.summary.length}`);
  assert.match(payload.summary, /截断/);
});

test("工具：没有未完成项时不给 note（避免噪音）", async () => {
  const tool = buildTaskTool({
    run: async () => ({ ok: true, summary: "好了", topology: null, parts: [], unfinished: [] }),
  });
  const r = await tool.execute("id4", { goal: "x" });
  assert.equal("note" in JSON.parse(r.content[0].text), false);
});

test("工具：执行体抛错时转成结构化错误（模型才知道怎么改）", async () => {
  const tool = buildTaskTool({
    run: async () => {
      throw new Error("会话工作区未就绪");
    },
  });
  await assert.rejects(() => tool.execute("id5", { goal: "x" }), /工作区未就绪/);
});

test("工具：direct 暴露（customTools 必须进 allowlist，否则模型看不见）", () => {
  /**
   * 这条断言记录的是**实测结论**，不是偏好。
   *
   * 第一版写 deferred + defaultActive:false，本意"按需取用"。结果门禁
   * 一跑：模型完全看不到 task —— `customTools` 与 MCP 扩展不同，必须
   * 出现在 createAgentSession 的 tools 字面量 allowlist 里才会被选中，
   * 否则 residentToolNames 这个过滤器把名字直接丢掉。
   *
   * 对 customTools 来说 "deferred" 不是"按需"，是"不存在"。
   */
  const tool = buildTaskTool({ run: async () => ({ ok: true, summary: "", topology: null, parts: [], unfinished: [] }) });
  assert.equal(tool.exposure, "direct");
  assert.equal(tool.defaultActive, true);
});

test("工具：描述里写明成本代价（约束误用的第一道防线）", () => {
  /* 藏不起来就必须说清楚它贵 —— 3-10 倍 token 是官方数字 */
  const tool = buildTaskTool({ run: async () => ({ ok: true, summary: "", topology: null, parts: [], unfinished: [] }) });
  assert.match(tool.description ?? "", /3-10 倍/);
});

test("工具：不声明 readOnly（子代理会改文件）", () => {
  const tool = buildTaskTool({ run: async () => ({ ok: true, summary: "", topology: null, parts: [], unfinished: [] }) });
  assert.equal(tool.annotations?.readOnlyHint, false);
});
