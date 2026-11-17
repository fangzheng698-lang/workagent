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
  /**
   * 交付方式。缺省 = `later`（本轮结束后由前端自动发出）；
   * `steer` = 已交给 Pi 的 steering 队列，等当前轮的工具跑完后注入，
   * **不能再由本队列自动发出**，否则同一句话会被发两遍。
   *
   * 缺省而不是必填：老草稿/旧调用点仍是三字段结构，纯逻辑门禁不用改。
   */
  delivery?: "later" | "steer";
  /** 仅 steer 项：送达状态由主进程的 `queue_update` 快照驱动。 */
  status?: "pending" | "cancelled";
};

/** 插话的最终结局（由 SDK 队列变化 / 用户撤回判定，渲染层不猜）。 */
export type SteerOutcome = "delivered" | "handled" | "cancelled";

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

/**
 * 插话入队。
 *
 * 与 `enqueue` 的区别只在交付方式：这条消息已经（或马上要）交给主进程的
 * `session.steer()`，本地队列项只是**给用户看的载体**，不是待发送工作。
 * 所以 `takeNext` 必须跳过它，撤回也要走主进程的 `clearQueue()`。
 *
 * 上限共用 MAX_QUEUE：两类消息一起算，避免"排队 5 条 + 插话 5 条"
 * 变成十条看不到底的条目。
 */
export function enqueueSteer(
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
  return {
    ok: true,
    queue: [...queue, { id, text: clean, queuedAt: now, delivery: "steer", status: "pending" }],
  };
}

/** 撤销一条（按 id）。返回新队列，原地不改。 */
export function dequeue(queue: QueuedMessage[], id: string): QueuedMessage[] {
  return queue.filter((m) => m.id !== id);
}

/**
 * 编辑一条待送达插话时，SDK 队列要怎么拆。
 *
 * Pi 只有「清空整队」，没有按 id 改一条。所以只能先全部取出，
 * 再把**没被编辑的**按原顺序送回去，被编辑的那条留给输入框。
 *
 * 只按文本多重集扣一次：连发两句相同的话时，只拆用户点的那一条。
 * 返回的 `rest` 不含被编辑项，调用方必须用它重建本地队列，
 * 不能假设「除了这一条，其他都还在」。
 */
export function planSteerEdit(
  queue: QueuedMessage[],
  id: string,
  drained: string[],
): { target: QueuedMessage; rest: string[] } | null {
  const target = queue.find((m) => m.id === id && m.delivery === "steer");
  if (!target) return null;
  const rest = [...drained];
  const at = rest.indexOf(target.text);
  /**
   * 点编辑的瞬间这条可能刚被注入当前轮。这时 drained 里没有它，
   * 绝不能把其余句子当成「要送回的剩余」——调用方会把它们标成已撤回。
   */
  if (at < 0) return null;
  rest.splice(at, 1);
  return { target, rest };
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
  const i = queue.findIndex((m) => m.delivery !== "steer");
  if (i < 0) return { next: null, rest: queue };
  return { next: queue[i], rest: queue.filter((_, idx) => idx !== i) };
}

/** 有多少条真的需要"本轮结束后自动发出"。插话项不算。 */
export function sendableCount(queue: QueuedMessage[]): number {
  return queue.filter((m) => m.delivery !== "steer").length;
}

/**
 * 用主进程的权威结局刷新本地插话项。
 *
 * · `delivered` / `handled`：SDK 已把这句注入当前轮 → 队列项移除，
 *   改由事件流在消息流里画一条用户气泡（不能两个地方同时显示）。
 * · `cancelled`：用户停止/撤回，原文已填回输入框 → **直接移除**。
 *   再留「已撤回 / 待送达」红条只会占对话框，用户已经能在输入框里重发。
 *
 * 只匹配 `status === "pending"` 的 steer 项：已被撤回的项不会被稍后到达的
 * `queue_update` 误判成"已送达"（这是 abort 与事件并发时的真实竞态）。
 */
export function reconcileSteerQueue(
  queue: QueuedMessage[],
  resolved: Array<{ text: string; outcome: SteerOutcome }>,
): QueuedMessage[] {
  let next = queue;
  for (const r of resolved) {
    const idx = next.findIndex(
      (m) => m.delivery === "steer" && m.status === "pending" && m.text === r.text,
    );
    if (idx < 0) continue;
    /* 送达与撤回都不再占队列：撤回的原文由调用方填回输入框。 */
    next = next.filter((_, i) => i !== idx);
  }
  return next;
}

/**
 * 用户气泡预览长度。
 *
 * 插话、排队、已送达补充都可能是一整段背景说明。列表和气泡若按全文
 * 撑开，一条就能把对话区或输入区顶出视口（用户截图：插话气泡铺满右栏）。
 * 超出部分折叠，点开再看全文 —— 不截断原文，模型仍收到完整文本。
 */
export const USER_BUBBLE_PREVIEW_CHARS = 280;

/** 折叠后保留的行数。和字数一起卡，避免一行超长或很多短行各绕过一边。 */
export const USER_BUBBLE_PREVIEW_LINES = 6;

export function userBubblePreview(text: string): { preview: string; folded: boolean } {
  const raw = text ?? "";
  const lines = raw.split("\n");
  const overLines = lines.length > USER_BUBBLE_PREVIEW_LINES;
  const overChars = raw.length > USER_BUBBLE_PREVIEW_CHARS;
  if (!overLines && !overChars) return { preview: raw, folded: false };
  const clipped = (overLines ? lines.slice(0, USER_BUBBLE_PREVIEW_LINES).join("\n") : raw);
  const preview = clipped.length > USER_BUBBLE_PREVIEW_CHARS
    ? clipped.slice(0, USER_BUBBLE_PREVIEW_CHARS).trimEnd()
    : clipped.trimEnd();
  return { preview, folded: true };
}

/** 插话等待时长的展示（与"排队"区分，避免用户以为没发出去）。 */
export function steerAgeLabel(queuedAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - queuedAt) / 1000));
  if (sec < 5) return "待送达";
  if (sec < 60) return `待送达 ${sec}s`;
  return `待送达 ${Math.floor(sec / 60)} 分钟`;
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
