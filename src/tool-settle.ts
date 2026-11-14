/**
 * 工具块的终态收敛（审批拒绝 / 断流补偿）。
 *
 * ## 为什么要单独一层
 *
 * `tool-start` 来自 SDK 的 `tool_execution_start`，**必然早于** `tool_call`
 * 里挂的人工审批 hook。审批被拒绝或 180s 超时自动拒绝时，
 * `approval-resolved` + `shell-blocked` 是在 hook **内部**发出的；而 SDK 的
 * `tool_execution_end`（block 路径同样会发，isError:true，callId 与 start
 * 一致）要等 hook 返回之后才到。原实现让 `shell-blocked` 另建一张 error
 * 卡片、不回写原块，于是那条 `phase: "running"` 在审批挂起期间以及
 * 「拒绝已落地 → SDK end 到达」之间一直转圈；SDK end 若因断流或版本差异
 * 没到，就永久停在 running：
 *
 *   · `ToolCallCard` 一直转圈、动词一直是「正在执行」
 *   · `turnPhase` 的 waiting 判定把整轮永久标成 running
 *
 * 而此时答案正文（连同复制 / 重新生成 / 分支操作栏）早已落地。一屏里
 * 同时出现「进行中」和「已完成」，用户读不出因果。
 *
 * ## 为什么不在主进程补发 tool-end
 *
 * pi-agent-core 1.5.2（1.4.0 同样）在 block 后经 `emitToolExecutionEnd`
 * **必然**发一条 `tool_execution_end`，Cortex 的 `case "tool_execution_end"`
 * 已转成 `tool-end`；再补一条就是同一 callId 的重复事件（trace 多记一条、
 * 渲染层重复 `setBlocks` + `refresh`、覆盖 result/durationMs）。而且
 * `parentToolCallId` 是「发起本次调用的父工具 id」，普通模型调用时为
 * `undefined`，nested 时是父 id —— 都不是 `tool-start` 用的
 * `event.toolCallId`，拿它当 callId 只会错配。断流兜底放渲染层才对。
 *
 * ## 什么时候可以收敛
 *
 * 只在确定不会再有结果时：审批**已决**（拒绝 / 超时）或 agent **彻底停下**
 * （`settled`）。审批卡还挂着等人点时保持 running 才是正确的，那时收敛
 * 会把「等你确认」误画成「已拦截」。
 *
 * ## 不变量
 *
 * 1. 幂等：只改 `phase === "running"` 的块，已有终态一律不动。
 * 2. 不新增卡片：一次调用只对应一张工具行（复用 `tool-start` 那块）。
 * 3. 迟到安全：即便事后补来一条 `tool-end`，它展开 `...b2.call` 时会
 *    保留 `blocked` 字段，`ToolCallCard` 仍按 `call.blocked` 显示「已拦截」，
 *    不会倒退回「正在执行」。
 */
import type { ChatBlock } from "./usePiRuntime";

export interface SettleOptions {
  /** 展示在工具卡片里的原因，写进 `call.blocked.reason`。 */
  reason: string;
  /** 只收敛指定工具的块。 */
  tool?: string;
  /** 只收敛最后一个匹配的块（一次审批只对应一次调用）。 */
  lastOnly?: boolean;
}

/**
 * 把残留的 running 工具块收敛成终态。
 *
 * 没有匹配项时返回**原数组引用**，让调用方既能判断「有没有收敛成功」，
 * 也能避免触发一次无意义的 React 重渲染。
 */
export function settleRunningTools(blocks: ChatBlock[], opts: SettleOptions): ChatBlock[] {
  const targets = new Set<number>();
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind !== "tool" || !b.call || b.call.phase !== "running") continue;
    if (opts.tool && b.call.tool !== opts.tool) continue;
    targets.add(i);
    if (opts.lastOnly) break;
  }
  if (!targets.size) return blocks;
  return blocks.map((b, i) => {
    if (!targets.has(i) || b.kind !== "tool" || !b.call) return b;
    return {
      ...b,
      call: {
        ...b.call,
        phase: "error" as const,
        blocked: { requested: b.call.arg, reason: opts.reason },
      },
    };
  });
}

/** 还有没有没收敛的工具块（调试与门禁用）。 */
export function hasRunningTool(blocks: ChatBlock[]): boolean {
  return blocks.some((b) => b.kind === "tool" && b.call?.phase === "running");
}
