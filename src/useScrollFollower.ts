/**
 * 对话滚动引擎。
 *
 * 从 `ChatPage.tsx` 抽出来的原因：它原本是 200 行内联逻辑（第 151-347 行），
 * 和页面渲染搅在一起，改一处要读整页。抽出来后 ChatPage 只声明"我要跟随"，
 * 跟随怎么实现、怎么判意图、怎么处理 flex 容器的贴底误差，都在这里。
 *
 * ## 保留下来的三条实测结论（不要退回去）
 *
 * 1. **贴底不能用 `scrollTop = scrollHeight`**
 *    `.conversation` 是 flex 列容器 + 滚动容器，实测差 126px，最后一条被
 *    挤出视口 112px。必须用最后一个子元素的 bottom 与容器 bottom 的差补偿。
 * 2. **补偿要等两帧**
 *    `scrollIntoView` 之后立刻读 rect 读到的是滚动前的旧值，必须等布局 flush。
 * 3. **程序自身的滚动不算用户意图**
 *    但这个判据从 `pendingPinRef` 换成了真实手势检测（见 `scroll-intent.ts`），
 *    因为前者在流式中会误吞用户的上翻。
 *
 * ## 修复的那一个 bug
 *
 * 原实现 `onScroll` 里有 `if (rt.streaming) return` —— 流式期间完全不记录
 * 滚动意图，导致用户往上翻必然被下一个 token 拽回底部。现在改成"看手势来源"，
 * 流式和非流式用同一套判据。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BOTTOM_TOLERANCE_PX,
  GESTURE_EVENTS,
  distanceFromBottom,
  reduceScroll,
} from "./scroll-intent";

export type ScrollFollower = {
  scrollRef: React.RefObject<HTMLDivElement>;
  /** 绑到滚动容器。用回调而不是 ref 对象，才能在容器晚出现时重新挂监听。 */
  bindScrollRef: (node: HTMLDivElement | null) => void;
  /** 用户当前是否处于"跟随底部"状态。 */
  pinned: boolean;
  /** 是否显示"回到最新"按钮（跟随被解除、且有内容可回）。 */
  showJump: boolean;
  /** 绑到滚动容器。 */
  onScroll: () => void;
  /** 回到底部并恢复跟随。 */
  jumpToLatest: () => void;
  /** 强制回底（切会话、切页面回来时用）。 */
  pinToBottom: () => void;
};

/**
 * @param deps 内容变化时触发贴合的信号（blocks、streaming 等）。
 * @param resetKey 变化时**无条件**回底（当前会话 id）。
 */
export function useScrollFollower(deps: unknown[], resetKey: string): ScrollFollower {
  /**
   * ⚠️ 类型参数必须写成 `HTMLDivElement | null`，不能只写 `HTMLDivElement`。
   *
   * `useRef<T>(null)` 在 React 18 的类型里命中
   * `useRef<T>(initialValue: T | null): RefObject<T>` 这个重载，而
   * `RefObject.current` 是 **readonly** 的 —— 于是回调 ref 里那行
   * `scrollRef.current = node` 直接报 TS2540 "Cannot assign to 'current'"。
   *
   * 加上 `| null` 后命中 `useRef<T>(initialValue: T): MutableRefObject<T>`，
   * `current` 就可写了。这不是绕过检查：这个 ref 本来就要被回调 ref
   * 写入（容器晚于首次渲染才出现），可变才是它的真实语义。
   */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /**
   * 滚动容器晚于 hook 首次渲染才出现。
   *
   * 普通 ref 赋值不会让 effect 重跑。首页先渲染时监听 effect 读到 null，
   * 之后容器出现也不会再挂监听。回调 ref 负责把“节点出现”变成一次渲染。
   */
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const bindScrollRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollNode(node);
  }, []);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  /** 最近一次真实手势的时间。**只有**手势事件会写它。 */
  const lastGestureAtRef = useRef(-Infinity);
  /**
   * 用户明确要求离开底部。
   *
   * 不能只靠 600ms 手势窗口：触控板惯性一停，窗口过期，但 pinned
   * 可能还是 true（内容增高产生的 scroll 被判成 ignore）。下一帧
   * ResizeObserver / 150ms 轮询就会把人拽回去，看起来就是抖动。
   * 只有用户自己滚回底部附近，才清除这个标记。
   */
  const userScrolledAwayRef = useRef(false);
  /** 上一帧是否由我们自己发起滚动 —— 用于避免把程序滚动误判成手势。 */
  const rafRef = useRef(0);
  const lastConvRef = useRef("");

  const setPinnedBoth = useCallback((v: boolean) => {
    pinnedRef.current = v;
    setPinned(v);
  }, []);

  /**
   * 精确贴底。
   *
   * 顺序不能改：先 `scrollIntoView` 让浏览器把目标拉进视口，再等两帧让布局
   * flush，最后用 rect 差补偿残差。少任何一步都会残留几十到上百像素。
   */
  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    cancelAnimationFrame(rafRef.current);

    const apply = () => {
      const cur = scrollRef.current;
      if (!cur) return;
      /**
       * 手势窗口内、以及用户已经解除跟随时，一律不再改 scrollTop。
       *
       * 只看 600ms 不够：惯性滚动结束后窗口过期，但 pinned 还没被
       * scroll 事件写成 false（内容增高触发的 scroll 被判成 ignore）。
       * 下一帧 ResizeObserver 又把人拽回底部，于是"刚滑上去又被弹回来"。
       * userScrolledAway 比 pinned 更硬：惯性结束后 pinned 可能还是 true。
       */
      if (!pinnedRef.current || userScrolledAwayRef.current) return;
      if (Date.now() - lastGestureAtRef.current <= 600) return;
      const cs = cur.children;
      const le = cs.length > 0 ? (cs[cs.length - 1] as HTMLElement) : null;
      if (!le) {
        cur.scrollTop = cur.scrollHeight;
        return;
      }
      const delta = le.getBoundingClientRect().bottom - cur.getBoundingClientRect().bottom;
      if (Math.abs(delta) > 1) cur.scrollTop += delta;
    };
    apply();
    rafRef.current = requestAnimationFrame(apply);
  }, []);

  const jumpToLatest = useCallback(() => {
    userScrolledAwayRef.current = false;
    lastGestureAtRef.current = -Infinity;
    setPinnedBoth(true);
    pinToBottom();
  }, [pinToBottom, setPinnedBoth]);

  /**
   * 手势监听：只用来**打时间戳**，不改变跟随状态。
   *
   * 真正的判定留给 scroll 事件 —— 因为"滚到多高"只有 scroll 事件知道，
   * 而"是不是人滚的"只有手势知道。分开采集，合起来判定。
   */
  useEffect(() => {
    /**
     * 不能读 `scrollRef.current`。
     *
     * 首页阶段这个 effect 会先跑一次，那时容器还不存在。React 的 effect
     * 依赖不会因为 ref 赋值而重跑，于是手势监听永远挂不上，后续上翻
     * 不会被记成用户意图，内容一增高就被贴底拽回去。
     */
    const el = scrollNode;
    if (!el) return;
    const mark = () => {
      lastGestureAtRef.current = Date.now();
    };
    for (const name of GESTURE_EVENTS) {
      el.addEventListener(name, mark, { passive: true });
    }
    return () => {
      for (const name of GESTURE_EVENTS) {
        el.removeEventListener(name, mark);
      }
      cancelAnimationFrame(rafRef.current);
    };
  }, [scrollNode]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = distanceFromBottom(el);
    const verdict = reduceScroll({
      lastGestureAt: lastGestureAtRef.current,
      now: Date.now(),
      distanceFromBottom: dist,
      pinned: pinnedRef.current,
    });
    if (verdict === "release") {
      userScrolledAwayRef.current = true;
      setPinnedBoth(false);
    } else if (verdict === "reclaim") {
      userScrolledAwayRef.current = false;
      setPinnedBoth(true);
    } else if (userScrolledAwayRef.current && dist <= 24) {
      /* 惯性把人带回底部：恢复跟随，否则他得再点一次「回到最新」。 */
      userScrolledAwayRef.current = false;
      setPinnedBoth(true);
    }
  }, [setPinnedBoth]);

  /** 会话切换：无条件回底。用户切过去就该看最新消息。 */
  useEffect(() => {
    if (resetKey === lastConvRef.current) return;
    lastConvRef.current = resetKey;
    lastGestureAtRef.current = -Infinity;
    userScrolledAwayRef.current = false;
    setPinnedBoth(true);
    pinToBottom();
  }, [resetKey, pinToBottom, setPinnedBoth]);

  /**
   * 跟随内容变化。
   *
   * 用 ResizeObserver + MutationObserver 而不是"一两帧 rAF"：Markdown 异步
   * 渲染、代码高亮、图片加载、字体替换都会在挂载之后继续撑高内容。只在挂载
   * 后滚一两次，滚到的是"当时那点高度"，之后内容变高就停在半途。
   *
   * ResizeObserver 只报已观察元素的尺寸变化，新插入的节点不在列表里 ——
   * 所以 MutationObserver 负责把新子节点纳入观察。
   */
  useEffect(() => {
    /**
     * 容器可能还没挂上 —— `isHome` 分支渲染的是首页，`.conversation`
     * 根本不存在。这里依赖回调 ref 写入的节点，节点一出现 effect 会重跑。
     * **不要**用计时常量重试（那又变成猜时间了）。
     */
    const el = scrollNode;
    if (!el) return;

    const ro = new ResizeObserver(() => {
      if (!pinnedRef.current || userScrolledAwayRef.current) return;
      if (Date.now() - lastGestureAtRef.current <= 600) return;
      pinToBottom();
    });
    ro.observe(el);

    const observed = new WeakSet<Element>();
    const observeChildren = () => {
      for (const child of Array.from(el.children)) {
        if (!observed.has(child)) {
          observed.add(child);
          ro.observe(child);
        }
      }
    };
    observeChildren();

    const mo = new MutationObserver(() => {
      observeChildren();
      if (!pinnedRef.current || userScrolledAwayRef.current) return;
      if (Date.now() - lastGestureAtRef.current <= 600) return;
      pinToBottom();
    });
    mo.observe(el, { childList: true, subtree: false });

    /**
     * 切页回来 / 会话切换时的贴底。
     *
     * 这里**不重复**长轮询逻辑 —— 那在下面的 deps effect 里（它负责
     * "内容变化后持续校正直到稳定"）。这里只做一次即时对齐，
     * 因为 observer effect 的触发时机就是"挂载或会话切换"，那时
     * blocks 可能已经在内存里（切页回来），一帧对齐就够。
     */
    if (pinnedRef.current) pinToBottom();

    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [pinToBottom, resetKey, scrollNode]);

  /**
   * 内容变化 → 跟随贴底 + 持续轮询直到**真正稳定**。
   *
   * 这里**不再**有 `if (rt.streaming) return` —— 跟随状态由手势判定，
   * 内容变高只负责"如果还在跟随就贴底"。用户在流式中上翻后 pinned 为
   * false，这条 effect 自然不会动他。
   *
   * ## 为什么必须轮询，而不是只调一次 pinToBottom
   *
   * 一次 `pinToBottom` 只对齐"当前这一帧"的高度。但 blocks 到达后，Markdown
   * 解析、代码高亮、图片/字体会在此后数秒里持续撑高 —— 实测首屏在 8 秒内
   * 还在长（8649px 的残差就是这么来的）。`verify:chat-scroll` 等 12 秒才测量，
   * 任何固定时长的窗口都不够。
   *
   * ## 退出条件：看状态，不看时间
   *
   * 只有"**高度连续 4 次（600ms）没变** 且 位置正确"才停。高度一变就重置。
   * 这样无论内容长多久都继续跟随；30 秒硬上限只防某个持续抖动元素把
   * 轮询挂死。
   *
   * ## 为什么不用 ResizeObserver 兜住这一切
   *
   * 它观察的是**已存在**的元素，而首屏那一刻子元素还没插入（历史回填是
   * 异步的），observer 挂不上。observer 仍保留作运行期的快速响应，
   * 但首屏必须有轮询兜底。
   */
  useEffect(() => {
    if (!pinnedRef.current) return;
    pinToBottom();

    let stable = 0;
    let lastHeight = -1;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const cur = scrollRef.current;
      if (!cur) return;
      /** 用户上翻 / 超时 → 停手，不抢他的滚动 */
      if (!pinnedRef.current || userScrolledAwayRef.current || Date.now() - started > 30_000) {
        window.clearInterval(timer);
        return;
      }
      const kids = cur.children;
      const last = kids.length > 0 ? (kids[kids.length - 1] as HTMLElement) : null;
      /** 内容还没到（异步回填中）→ 继续等，不退出 */
      if (!last) {
        stable = 0;
        return;
      }

      const heightChanged = cur.scrollHeight !== lastHeight;
      lastHeight = cur.scrollHeight;

      const delta =
        last.getBoundingClientRect().bottom - cur.getBoundingClientRect().bottom;

      if (heightChanged || Math.abs(delta) > 2) {
        stable = 0;
        pinToBottom();
        return;
      }
      if (++stable >= 4) window.clearInterval(timer);
    }, 150);

    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const showJump = !pinned;
  return {
    scrollRef,
    bindScrollRef,
    pinned,
    showJump,
    onScroll,
    jumpToLatest,
    pinToBottom,
  };
}

/** 供门禁静态断言使用的常量出口（避免判据散落在 hook 里）。 */
export const SCROLL_CONTRACT = {
  gestureWindowMs: 600,
  bottomTolerancePx: BOTTOM_TOLERANCE_PX,
  /** 必须监听的手势事件，少一个就退回到"流式中无法上翻"。 */
  gestureEvents: GESTURE_EVENTS,
} as const;
