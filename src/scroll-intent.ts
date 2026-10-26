/**
 * 滚动意图判定 —— 纯函数。
 *
 * ## 为什么必须重写
 *
 * 现在 `ChatPage.tsx` 的 `onScroll` 是这样：
 *
 * ```ts
 * if (pendingPinRef.current) return;   // 自己滚的不算
 * if (rt.streaming) return;            // ★ 流式期间直接放弃判定
 * stickBottomRef.current = dist < 80;
 * ```
 *
 * 第二行是**回避**不是解决。注释写得很诚实："输出时内容持续增高，
 * 浏览器会不断调整 scrollTop，产生的 scroll 事件与用户真的往上翻无法区分"。
 *
 * 于是代价变成：**流式输出期间，用户往上翻不可能生效** —— 刚滚上去，
 * 下一个 token 到达就被拽回底部。长任务（一次跑几分钟）里这是最难受的
 * 一件事：想回看上面刚说的那段话，做不到。
 *
 * ## 正确的判据：看意图来源，不看滚动结果
 *
 * `scroll` 事件无法区分"内容变高了所以 scrollTop 变了"和"用户滚了"。
 * 但**手势事件**可以区分 —— 鼠标滚轮、触控板、触摸、拖滚动条、
 * 键盘翻页，这些只有用户能产生，内容增高永远不会产生它们。
 *
 * 所以：先记录"最近有没有真实手势"，再用 scroll 事件的结果去判"是不是滚到了底"。
 * 两者组合才既能在流式中正确响应上翻，又不会在内容增高时误判为"用户离开底部"。
 *
 * pi-desktop 的 `useTranscriptScroll.ts:205-214` 挂的正是这几个监听
 * （wheel / touchstart / touchmove / pointerdown），这里把判定抽成纯函数。
 */

/** 真实手势事件种类。`scroll` 故意不在其中。 */
/**
 * pointerdown 不能算"用户要离开底部"。
 *
 * 点对话里的折叠、复制、代码块都会产生 pointerdown。若把它记成手势，
 * 紧接着的程序贴底会被 600ms 窗口拦住，scroll 事件又把 pinned 设成 false，
 * 下一帧内容增高再贴底 —— 视图就在两个位置之间抖。
 * 真正表示"我要往上翻"的只有滚轮、触控板和触摸。
 */
export const GESTURE_EVENTS = ["wheel", "touchstart", "touchmove"] as const;
export type GestureEventName = (typeof GESTURE_EVENTS)[number];

/**
 * 一次手势的"有效期"。
 *
 * 手势触发的 scroll 事件是异步来的，中间可能夹着内容增高。给一个短窗口，
 * 期内到达的 scroll 事件归因给用户。
 *
 * 取 600ms 而不是更短：触控板的惯性滚动会持续几百毫秒；更短会把惯性
 * 尾巴误判成"内容增高导致"，从而在用户还在滑的时候重新吸附到底部。
 */
export const GESTURE_WINDOW_MS = 600;

/** 判"到底了"的容差。亚像素 DPR 会让精确相等几乎永不成立。 */
export const BOTTOM_TOLERANCE_PX = 24;

export type ScrollVerdict =
  /** 用户手势导致、且滚离了底部 → 解除跟随 */
  | "release"
  /** 用户手势导致、滚回底部附近 → 恢复跟随 */
  | "reclaim"
  /** 非手势导致（内容增高/程序滚动）→ 跟随状态不变 */
  | "ignore";

/**
 * 判定一次 scroll 事件该怎么影响"跟随底部"状态。
 *
 * @param opts.lastGestureAt 最近一次真实手势的时间戳（无手势传 -Infinity）
 * @param opts.now 当前时间戳
 * @param opts.distanceFromBottom 距底部的像素距离
 * @param opts.pinned 当前是否处于跟随状态
 */
export function reduceScroll(opts: {
  lastGestureAt: number;
  now: number;
  distanceFromBottom: number;
  pinned: boolean;
}): ScrollVerdict {
  const { lastGestureAt, now, distanceFromBottom, pinned } = opts;
  const fromGesture = now - lastGestureAt <= GESTURE_WINDOW_MS;
  /**
   * 非手势事件直接忽略。
   *
   * 这一条就是原实现 `if (rt.streaming) return` 想做的事，但判据换成了
   * "有没有手势"而不是"是不是在流式"—— 于是流式期间的手势照样被采纳，
   * 静止期间的内容增高也照样被忽略。两个方向都对了。
   */
  if (!fromGesture) return "ignore";

  const atBottom = distanceFromBottom <= BOTTOM_TOLERANCE_PX;
  if (atBottom && !pinned) return "reclaim";
  if (!atBottom && pinned) return "release";
  return "ignore";
}

/**
 * 距底部距离。
 *
 * 注意容差：`scrollHeight - scrollTop - clientHeight` 在 flex 容器、
 * 分数 DPR、以及内容正在增高时可能得到很小的负数或小数，直接与 0 比较
 * 会误判。
 */
export function distanceFromBottom(el: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

/**
 * 内容增高后的期望 scrollTop。
 *
 * ⚠️ 这个函数返回的是**近似值**，不用于精确贴底。
 *
 * 实测结论（见 ChatPage 原注释）：`.conversation` 同时是 flex 列容器和
 * 滚动容器时，`scrollTop = scrollHeight` 会差 126px，最后一条被挤出视口
 * 112px。精确对齐必须用"最后一个子元素的 bottom 与容器 bottom 的差"补偿。
 * 这里只用于判断"是否需要补偿"，不用于最终定位。
 */
export function needsPin(opts: {
  pinned: boolean;
  lastBottom: number | null;
  containerBottom: number;
}): boolean {
  if (!opts.pinned) return false;
  if (opts.lastBottom === null) return true;
  return Math.abs(opts.lastBottom - opts.containerBottom) > 2;
}
