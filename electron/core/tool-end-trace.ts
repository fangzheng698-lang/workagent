/**
 * `tool_execution_end` 的证据链策略 —— 纯函数，门禁直接 import 真逻辑。
 *
 * ## 为什么单独一个文件
 *
 * `pi-runtime.ts` 有两万行、依赖 Electron 与 SDK，没法在 Node 里实例化。
 * 而"这次工具调用该不该落一行 trace、耗时写多少"是**纯判定**：
 * 输入只有 SDK 事件字段，输出只有一条记录或 null。抽出来才能被门禁验证，
 * 而不是靠人眼看正则。
 *
 * ## 判据：SDK 的 durationMs 到底代表什么
 *
 * `pi-agent-core/dist/agent-loop.js` 的 `emitToolExecutionEnd` 只在
 * `finalized.durationMs !== undefined` 时才带该字段；而 `durationMs` 由
 * `executePreparedToolCall` 用 monotonic clock 测出，**只有真的执行过工具
 * 才有**。审批拒绝 / 路径守卫 / 输出截断 / 用户中止这几条
 * 未执行路径构造的 finalized 都没有它，但 SDK 按契约仍会补发
 * `tool_execution_end`（渲染层靠这条把「正在执行」收敛成终态）。
 *
 * 旧实现拿 `Date.now() - tool_execution_start` 自算耗时，于是：
 *
 *   · 漫长的审批等待被记成「工具跑了 N 秒」—— 工具根本没跑
 *   · 未执行的调用在 `traceCountsByTool` 里算成一次调用
 *   · 加上独立 `pi.on("tool_execution_end")` 诊断监听各写一行，
 *     一次被拦最多落 3 行（1 条 blocked + 2 条 tool）
 *
 * 现在统一成：**执行过 → 落唯一一行，耗时取 SDK 值；没执行 → 不落**，
 * 各阻断分支自己写的 `type: "blocked"` 就是这次调用的完整记录。
 */

/** 慢工具阈值。只影响诊断文案与 slowToolStats，不影响是否落 trace。 */
export const SLOW_TOOL_MS = 5000;

/**
 * SDK durationMs 的合法性判定。
 *
 * 返回 null 表示"这次工具没有真正执行"。刻意只认非负有限数：
 * NaN / Infinity / 负数 / 字符串都不是 SDK 会给出的值，宽松放行会让
 * 判据在脏数据面前悄悄失效，block 路径又重新写进调用统计。
 */
export function sdkDurationMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export type ToolEndTrace = {
  type: "tool";
  tool: string;
  requested: string;
  ok: boolean;
  durationMs: number;
  /** 只有慢的或失败的才写，避免 trace 变成噪音。 */
  reason?: string;
  /**
   * 结果载荷（训练/重放三元组的 result 一侧）。见 traceResultPayload()。
   * 成功与失败都落 —— 失败的报错文本正是"这次为什么没成"的证据。
   */
  result?: string;
  /** 规范化后的完整文本长度（截断前）。与 result 配对出现。 */
  resultChars?: number;
  /** true = 超过 MAX_TRACE_RESULT_CHARS 被截断，如实标注，不假装完整。 */
  resultTruncated?: boolean;
};

/**
 * 结果载荷上限（字符）。trace 是证据链不是全量日志：read 返回整个文件、
 * bash 返回几万行输出的场景按上限截断，防止 trace.jsonl 膨胀。
 * 截断必须带 resultTruncated 标记 —— 和 extractDiff 的 diffTruncated 同一纪律。
 */
export const MAX_TRACE_RESULT_CHARS = 4000;

/**
 * 把 SDK 的原始结果规范化为纯文本。
 *
 * 判据与 pi-runtime 的 summarizeResult 对齐（string / {content} /
 * content 数组 / {stdout}），但**不截 400** —— 截断决策归
 * traceResultPayload，按 MAX_TRACE_RESULT_CHARS 统一执行。
 * 未知形态返回空串：宁可少记，不可记错。
 */
export function normalizeToolResult(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.content === "string") return o.content;
    if (Array.isArray(o.content)) {
      const text = o.content
        .map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : ""))
        .join("");
      if (text) return text;
    }
    if (typeof o.stdout === "string") return o.stdout;
  }
  return "";
}

export type TraceResultPayload = {
  result: string;
  resultChars: number;
  resultTruncated: boolean;
};

/**
 * 一次工具调用的结果载荷。
 *
 * @returns null = 没有可落的结果文本（空结果 / 未知形态），记录保持纯元数据。
 */
export function traceResultPayload(raw: unknown): TraceResultPayload | null {
  const text = normalizeToolResult(raw);
  if (!text) return null;
  if (text.length <= MAX_TRACE_RESULT_CHARS) {
    return { result: text, resultChars: text.length, resultTruncated: false };
  }
  return {
    result: text.slice(0, MAX_TRACE_RESULT_CHARS),
    resultChars: text.length,
    resultTruncated: true,
  };
}

/**
 * 一次 `tool_execution_end` 该落什么 trace。
 *
 * @returns null = 工具没执行，不落 `type: "tool"` 记录。
 *          这**不影响** UI 需要的 `tool-end` 事件，那个由调用方另行 emit。
 */
export function toolEndTrace(e: {
  durationMs?: unknown;
  isError?: boolean;
  toolName?: string;
  requested?: string;
  /** SDK 的原始结果对象；落不落载荷由 traceResultPayload 判定。 */
  result?: unknown;
}): ToolEndTrace | null {
  const ms = sdkDurationMs(e.durationMs);
  if (ms === null) return null;
  const ok = !e.isError;
  const slow = ms > SLOW_TOOL_MS;
  const reason = slow || !ok
    ? `${ok ? "完成" : "失败"}，耗时 ${(ms / 1000).toFixed(1)}s`
    : undefined;
  const payload = traceResultPayload(e.result);
  return {
    type: "tool",
    tool: e.toolName ?? "unknown",
    requested: e.requested ?? "",
    ok,
    durationMs: ms,
    ...(reason ? { reason } : {}),
    ...(payload ? { result: payload.result, resultChars: payload.resultChars, resultTruncated: payload.resultTruncated } : {}),
  };
}

/**
 * 慢工具统计的取样值。
 *
 * null = 不计入（没执行过，或不够慢）。审批等待绝不能混进"哪个工具慢"。
 */
export function slowToolSample(value: unknown): number | null {
  const ms = sdkDurationMs(value);
  return ms !== null && ms > SLOW_TOOL_MS ? ms : null;
}
