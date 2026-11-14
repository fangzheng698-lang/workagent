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
 * 才有**。审批拒绝 / 180s 超时 / 路径守卫 / 输出截断 / 用户中止这几条
 * 未执行路径构造的 finalized 都没有它，但 SDK 按契约仍会补发
 * `tool_execution_end`（渲染层靠这条把「正在执行」收敛成终态）。
 *
 * 旧实现拿 `Date.now() - tool_execution_start` 自算耗时，于是：
 *
 *   · 180s 审批等待被记成「工具跑了 180 秒」—— 工具根本没跑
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
};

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
}): ToolEndTrace | null {
  const ms = sdkDurationMs(e.durationMs);
  if (ms === null) return null;
  const ok = !e.isError;
  const slow = ms > SLOW_TOOL_MS;
  const reason = slow || !ok
    ? `${ok ? "完成" : "失败"}，耗时 ${(ms / 1000).toFixed(1)}s`
    : undefined;
  return {
    type: "tool",
    tool: e.toolName ?? "unknown",
    requested: e.requested ?? "",
    ok,
    durationMs: ms,
    ...(reason ? { reason } : {}),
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
