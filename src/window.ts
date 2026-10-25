/**
 * 有界挂载窗口 —— 长会话只渲染最近一段，避免几千个 DOM 节点。
 *
 * ## 为什么必须有上界
 *
 * 真实会话可以到几百轮。每轮展开时内含工具行、diff 卡片、Markdown，
 * 一个 1500 块的会话能产生上万 DOM 节点。后果不是"慢一点"：
 *
 *   · 首屏白屏时间从 0.3s 涨到 5s 以上（实测 46 块 2.1s，块数线性上升）
 *   · 每次流式追加都要 diff 整棵树，打字卡顿
 *   · 滚动贴底的计算成本随节点数上升，越用越飘
 *
 * 但**不能直接截断**：用户往上翻要能看到全部历史，那是会话记录，
 * 不是可以丢的缓存。所以是"渐进加载"：默认渲染最近 N 轮，往上滚
 * 到底时再追加前一批。
 *
 * ## 为什么按"轮"而不是按"块"切
 *
 * 块没有独立语义（一条工具调用单独出现没有意义），按块切会把一轮
 * 劈成两半：上半截在窗口外、下半截在窗口内，渲染出来是残缺的一轮。
 * 按轮切，窗口边界永远落在轮与轮之间。
 *
 * ## 一条不变量
 *
 * **窗口必须包含最后一个 turn**（最新那一轮）。用户在底部，
 * 正在等这一轮的结果；把它切掉等于把主画面丢了。
 */
import type { TurnOrBlock } from "./turn-group";

/** 默认挂载窗口（按 turn 计，不含顶层 block）。 */
export const DEFAULT_WINDOW_TURNS = 40;

/** 每次向上加载多少轮。 */
export const WINDOW_STEP_TURNS = 30;

/**
 * 从尾部取最近 `limit` 个 turn，并**保留它们之间的顶层 block**。
 *
 * ## 为什么顶层 block 要跟着一起保留
 *
 * 压缩分界行是顶层 block。如果窗口只保留 turn、把中间的压缩块丢掉，
 * 用户就看不到"这之前被摘要过"—— 而那正是理解上下文的关键。
 *
 * 规则：先找到窗口起点（第 len-limit 个 turn 的位置），从这个位置往后
 * 全部保留（turn 和 block 都要）。
 *
 * ## `visibleTurns` 可以小于 `limit`
 *
 * 会话本来就短时直接全给，不做任何裁剪。
 */
export function trimWindow(
  groups: TurnOrBlock[],
  limit: number = DEFAULT_WINDOW_TURNS,
): { groups: TurnOrBlock[]; hiddenTurns: number; startIndex: number } {
  const total = groups.filter((g) => g.kind === "turn").length;
  if (limit <= 0 || total <= limit) {
    return { groups, hiddenTurns: 0, startIndex: 0 };
  }

  /** 从尾部往回数 limit 个 turn，记下它的下标。 */
  let seen = 0;
  let startIndex = 0;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (groups[i].kind !== "turn") continue;
    seen += 1;
    if (seen === limit) {
      startIndex = i;
      break;
    }
  }

  return {
    groups: groups.slice(startIndex),
    hiddenTurns: total - limit,
    startIndex,
  };
}

/**
 * 是否应该显示"加载更早的 N 轮"提示。
 *
 * 只在真的还有隐藏轮次时显示 —— 显示一个点了没反应的按钮比不显示更糟。
 */
export function canLoadMore(hiddenTurns: number): boolean {
  return hiddenTurns > 0;
}

/**
 * 下一次点击"加载更早"时窗口应该多大。
 *
 * 累加而不是翻倍：翻倍在长会话里会让第三次点击一次塞进 160 轮，
 * 又把性能问题带回来。固定步长让代价可预测。
 */
export function nextWindowSize(current: number): number {
  return Math.max(DEFAULT_WINDOW_TURNS, current) + WINDOW_STEP_TURNS;
}

/**
 * 窗口扩大后应保持滚动位置的补偿量。
 *
 * ## 为什么必须补偿
 *
 * 往上加载历史会让内容在**上方**插入。浏览器保持 `scrollTop` 数值不变，
 * 于是用户眼前的内容会突然向下跳好几屏 —— 他刚看到的上下文消失了。
 *
 * 正确做法：加载前记下内容总高，加载后把 `scrollTop` 增加同样的差值，
 * 视觉位置就保持不变。这个函数只负责算差值，DOM 操作交给调用方。
 */
export function scrollCompensation(heightBefore: number, heightAfter: number): number {
  return Math.max(0, heightAfter - heightBefore);
}
