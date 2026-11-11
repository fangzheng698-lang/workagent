/**
 * 事件链门禁：验证 trajectory 归一化的完整性 + thinking 元数据边界。
 *
 * ## 守的两件事
 *
 * 1. **链条完整**：用户消息 / 思考 / 工具 / 拦截 / 错误 / 压缩 都要出现在
 *    同一条按 seq 排序的链上，不掉事件、不乱序。
 *    这是"整个事件链条"这个需求的验收点 —— 少一类就不算完整。
 *
 * 2. **思考只存元数据**：`thinking` 事件必须**不含推理原文**。
 *    这是刻意的隐私/容量边界（原文可能夹带读过的文件片段、推测的用户意图，
 *    长任务下还会让 trace.jsonl 膨胀到几十 MB）。
 *    这条断言是防止后来者"顺手"把原文塞进 message 字段。
 *
 * ## 为什么直接跑编译产物
 *
 * `dist-electron/plugins/enterprise/trajectory.js` 是 tsc 的真实输出，与运行时同源。
 * 手抄一份逻辑进单测反而可能抄错、且会和源码漂移。
 */
import assert from "node:assert/strict";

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

const { normalizeTrace } = await import("../dist-electron/plugins/enterprise/trajectory.js");

/* ── 1. 链条完整性 ── */

const fullRows = [
  { ts: "2026-10-23T14:00:00.000Z", type: "prompt", message: "帮我改布局" },
  { ts: "2026-10-23T14:00:02.100Z", type: "thinking", message: "12 段 / 840 字", durationMs: 2100 },
  { ts: "2026-10-23T14:00:03.000Z", type: "tool", tool: "read", requested: "src/styles.css", ok: true, durationMs: 12 },
  { ts: "2026-10-23T14:00:04.000Z", type: "tool", tool: "edit", requested: "src/styles.css", ok: true, durationMs: 27 },
  { ts: "2026-10-23T14:00:05.000Z", type: "blocked", tool: "bash", reason: "部分信任下阻断", requested: "rm -rf /" },
  { ts: "2026-10-23T14:00:06.000Z", type: "error", message: "网关 502" },
  { ts: "2026-10-23T14:00:07.000Z", type: "compaction", message: "上下文压缩" },
];

const ev = normalizeTrace(fullRows);

check("所有输入行都产出了事件（不丢类型）", () => {
  assert.equal(ev.length, fullRows.length, `期望 ${fullRows.length} 条，实际 ${ev.length}`);
});

check("seq 从 1 连续递增（链条不乱序）", () => {
  ev.forEach((e, i) => assert.equal(e.seq, i + 1));
});

check("六类事件都在链上", () => {
  const types = new Set(ev.map((e) => e.type));
  for (const t of ["user_message", "thinking", "tool_call", "blocked", "error", "compaction"]) {
    assert.ok(types.has(t), `缺少事件类型 ${t}`);
  }
});

check("工具调用带 durationMs（能看出耗时）", () => {
  const tools = ev.filter((e) => e.type === "tool_call");
  assert.equal(tools.length, 2);
  for (const t of tools) assert.equal(typeof t.durationMs, "number");
});

check("拦截事件保留原因（可追溯为什么被拦）", () => {
  const b = ev.find((e) => e.type === "blocked");
  assert.ok(b);
  assert.equal(b.status, "blocked");
  assert.match(b.detail ?? "", /阻断/);
});

/* ── 2. thinking 元数据边界 ── */

check("thinking 事件带耗时与段数字数", () => {
  const t = ev.find((e) => e.type === "thinking");
  assert.ok(t, "缺少 thinking 事件");
  assert.equal(t.durationMs, 2100);
  assert.match(t.summary ?? "", /12 段/);
  assert.match(t.summary ?? "", /840 字/);
});

check("thinking 不含推理原文（隐私/容量边界）", () => {
  const t = ev.find((e) => e.type === "thinking");
  /**
   * detail 必须为空 —— 它是"全文"字段，一段真实推理会落在这里。
   * summary 里只允许出现元数据（段数/字数），不允许出现成段文本。
   */
  assert.equal(t.detail, undefined, "thinking 不应带 detail（那是原文位）");
  const s = t.summary ?? "";
  assert.ok(s.length < 40, `summary 过长（${s.length} 字），疑似夹带原文`);
  /**
   * summary 必须是**纯元数据形状** "N 段 / M 字"，不带任何前缀。
   *
   * 曾经这里允许 `^\S*思考` —— 于是归一化层拼了"思考 "、UI 的类型标签
   * 又写了「思考」，两层叠加显示成"思考 思考 17 段 / 69 字"。
   * 文案是展示层的职责，数据层只给数字。
   */
  assert.match(s, /^\d+ 段 \/ \d+ 字$/, `summary 形状异常：${s}`);
});

check("thinking 状态恒为 ok（推理不存在失败）", () => {
  const t = ev.find((e) => e.type === "thinking");
  assert.ok(t.status === "ok");
});

/* ── pending 语义守卫 ── */

/**
 * `pending` 只允许表示「正在进行中」。
 *
 * 曾经 path_rewritten 与 completion_gate:skip 都用它表达"这不是结论"，
 * 结果 UI 把历史记录渲染成一批永远不结束的琥珀条（实测初始状态 9 条）。
 * 这条断言：normalizeTrace 的输出里**不允许出现 pending** ——
 * 落盘的都是已发生事实，进行中状态只应存在于实时段（由前端注入）。
 */
check("落盘轨迹里不出现 pending（pending 只用于实时进行中）", () => {
  const withPending = ev.filter((e) => e.status === "pending");
  assert.equal(
    withPending.length, 0,
    `发现 ${withPending.length} 条 pending：${withPending.map((e) => e.type).join(",")}`,
  );
});

check("路径改写在链条里是 ok（已发生的既成事实）", () => {
  const rows = [
    { ts: "2026-10-23T14:00:00.000Z", type: "tool", tool: "read", requested: "/etc/passwd", resolved: "会话目录/passwd" },
  ];
  const out = normalizeTrace(rows);
  const rw = out.find((e) => e.type === "path_rewritten");
  assert.ok(rw, "未产出 path_rewritten 事件");
  assert.equal(rw.status, "ok");
});

/* ── 3. 边界情况 ── */

check("畸形行跳过而不是抛错（回放不能因一条脏数据打不开）", () => {
  const out = normalizeTrace([
    { ts: "2026-10-23T14:00:00.000Z", type: "prompt", message: "ok" },
    { type: "prompt" },                       // 缺 ts
    null,                                      // 空行
    { ts: "2026-10-23T14:00:01.000Z", type: "tool", tool: "read", ok: true },
  ]);
  assert.equal(out.length, 2);
});

check("未知类型不静默丢弃（便于发现问题）", () => {
  const out = normalizeTrace([
    { ts: "2026-10-23T14:00:00.000Z", type: "weird-new-type" },
  ]);
  assert.equal(out.length, 1);
  assert.match(out[0].summary ?? "", /未知事件类型/);
});

check("空输入返回空数组", () => {
  assert.deepEqual(normalizeTrace([]), []);
});

console.log("");
console.log(fails === 0 ? "事件链门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
