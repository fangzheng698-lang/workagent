/**
 * 回答队列 —— 流式中提交的消息排队等待，而不是被丢掉或直接拒绝。
 *
 * ## 为什么需要它
 *
 * 现在流式期间发送键变成停止键，用户**没法提交下一条**。真实场景里
 * 这很别扭：
 *
 *   · 模型在跑一个长任务，用户看完输出想起"还要它顺手看下 X"
 *   · 想补充约束（"别改 public/ 下的文件"）
 *
 * 这些都应该排队。等本轮结束自动发出，而不是要求用户盯着等、或者
 * 直接拒绝（"上一轮还在跑"这种提示是让用户为系统的限制买单）。
 *
 * ## 与「中止」的区别
 *
 * 排队**不打断**当前执行。想立刻换话题要按停止键 —— 那是显式中止。
 * 两者不能合并成一个按钮：一个是"稍后说"，一个是"现在停"。
 *
 * ## 队列要有界
 *
 * 无界队列会变成"用户排了 20 条，模型跑完一条一条执行到天亮"。
 * 上限 5 条，超了明确告知 —— 不静默丢弃，也不无限增长。
 */

/** 队列上限。 */
export const MAX_QUEUE = 5;

/** 一条待发送的消息。 */
export type QueuedMessage = {
  /** 稳定 id，用于单条撤销。 */
  id: string;
  /** 原始文本（已 trim）。 */
  text: string;
  /** 排队时刻，用于展示"排队 32s"。 */
  queuedAt: number;
};

/** 入队结果。 */
export type EnqueueResult =
  | { ok: true; queue: QueuedMessage[] }
  | { ok: false; reason: string };

/**
 * 入队。
 *
 * ## 为什么空消息不算错误
 *
 * 用户可能只是按了回车而输入框是空的。返回 `ok: true` 并原样返回队列
 * 会让调用方误以为加进去了。所以空消息返回 `ok: false` 但理由是
 * 中性的 —— 调用方据此**静默忽略**，不弹提示。
 */
export function enqueue(
  queue: QueuedMessage[],
  text: string,
  id: string,
  now: number,
): EnqueueResult {
  const clean = text.trim();
  if (!clean) return { ok: false, reason: "" };
  if (queue.length >= MAX_QUEUE) {
    return {
      ok: false,
      reason: `最多排队 ${MAX_QUEUE} 条，先等本轮结束或撤销一条`,
    };
  }
  return { ok: true, queue: [...queue, { id, text: clean, queuedAt: now }] };
}

/** 撤销一条（按 id）。返回新队列，原地不改。 */
export function dequeue(queue: QueuedMessage[], id: string): QueuedMessage[] {
  return queue.filter((m) => m.id !== id);
}

/**
 * 取出下一条要发送的消息。
 *
 * 返回 `{ next, rest }`：`next` 为 null 表示队列空。
 *
 * ## 为什么一次只发一条
 *
 * 连续把多条塞给模型会让它们合并成一轮，用户看不到"每条各自的结果"。
 * 一条一条来，每条都有完整的答复，符合他排队的本意。
 */
export function takeNext(
  queue: QueuedMessage[],
): { next: QueuedMessage | null; rest: QueuedMessage[] } {
  if (queue.length === 0) return { next: null, rest: queue };
  return { next: queue[0], rest: queue.slice(1) };
}

/**
 * 是否该在"本轮刚结束"时自动发出下一条。
 *
 * ## 判据为什么是"空闲 + 有货 + 没被中止"
 *
 * · 还在流式 → 不能发（会撞上正在跑的那一轮）
 * · 队列空 → 没什么可发
 * · **本轮是被用户中止的** → 不发。
 *
 * 最后一条是关键：用户按停止键的意思是"停下来，别再自己往下跑了"。
 * 如果他中止后队列立刻自动发出下一条，那个中止就白按了 ——
 * 而且用户会以为程序没听他的。中止后队列保留，等他自己点发送。
 */
export function shouldAutoSend(opts: {
  streaming: boolean;
  queueLength: number;
  aborted: boolean;
}): boolean {
  if (opts.streaming) return false;
  if (opts.queueLength === 0) return false;
  if (opts.aborted) return false;
  return true;
}

/**
 * 排队时长的展示。
 *
 * 超过 1 分钟才显示秒数意义不大，改用"1 分钟"这种粗粒度 ——
 * 用户只需要知道"等了有一会儿了"。
 */
export function queueAgeLabel(queuedAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - queuedAt) / 1000));
  if (sec < 5) return "刚排队";
  if (sec < 60) return `排队 ${sec}s`;
  const min = Math.floor(sec / 60);
  return `排队 ${min} 分钟`;
}
