/**
 * 滚动条自动隐藏 —— 滚动时才浮出一条，停手 1 秒淡出。
 *
 * ## 为什么不用原生滚动条
 *
 * 实测（Electron 40 / 本机，2026-11-05）：
 *   · `::-webkit-scrollbar { width:0 / display:none }` **完全不生效**，
 *     容器照样被占掉 15px；
 *   · 只有 `scrollbar-width: none` 能归零，但它会让滚动条永久消失，
 *     用户就不知道"这里还能往下翻"；
 *   · macOS 的 AppleShowScrollBars=Automatic 在接鼠标时还会强制常显。
 *
 * 所以原生滚动条在 styles.css 里统一关掉，这里自己画一条**浮层**
 * 指示器：绝对定位、不占布局、跟随滚动位置，停手 1 秒淡出。
 * 这样表现完全可控，也不受各平台滚动条设置影响。
 *
 * ## 为什么用捕获阶段的 scroll 监听
 *
 * scroll 不冒泡，但会在**捕获阶段**经过 document。一次监听就能
 * 覆盖所有滚动容器，包括 React 运行时才挂载的（抽屉、弹层、门户）。
 * 逐个 addEventListener 既要管挂载/卸载，又必然漏掉后出现的容器。
 */

/** 静止多久算「滚完了」。用户要求约 1 秒。 */
const IDLE_MS = 1000;
/** 浮条粗细，与 CSS 的 .sb-thumb 保持一致。 */
const THICK = 6;
/** 浮条离容器边缘的间距。 */
const GAP = 2;

type Bar = {
  el: HTMLDivElement;
  /** 最近一次滚动时间，用于淡出计时 */
  timer: number;
  /** 绑定的滚动容器 */
  host: Element | null;
};

const bars = new Map<Element, Bar>();

function ensureBar(host: Element, horizontal: boolean): Bar {
  const want = horizontal ? "h" : "v";
  const existing = bars.get(host);
  if (existing) {
    // 同一容器这次只滚了另一个方向：换轴向重建，避免两条浮条打架
    if (existing.el.dataset.axis === want) return existing;
    existing.el.remove();
    if (existing.timer) window.clearTimeout(existing.timer);
  }

  const el = document.createElement("div");
  el.className = `sb-thumb ${horizontal ? "horizontal" : "vertical"}`;
  el.dataset.axis = want;
  document.body.appendChild(el);

  const bar: Bar = { el, timer: 0, host };
  bars.set(host, bar);
  return bar;
}

/** 把浮条摆到滚动容器当前滚动位置对应的位置上。 */
function place(bar: Bar, host: Element, horizontal: boolean) {
  const r = host.getBoundingClientRect();
  if (horizontal) {
    const track = r.width - GAP * 2;
    const total = host.scrollWidth;
    const ratio = total > 0 ? Math.min(1, r.width / total) : 1;
    const len = Math.max(24, track * ratio);
    const maxScroll = Math.max(1, total - r.width);
    const pos = (host.scrollLeft / maxScroll) * (track - len);
    bar.el.style.left = `${r.left + GAP + Math.max(0, pos)}px`;
    bar.el.style.width = `${len}px`;
    bar.el.style.top = `${r.bottom - THICK - GAP}px`;
    bar.el.style.height = `${THICK}px`;
  } else {
    const track = r.height - GAP * 2;
    const total = host.scrollHeight;
    const ratio = total > 0 ? Math.min(1, r.height / total) : 1;
    const len = Math.max(24, track * ratio);
    const maxScroll = Math.max(1, total - r.height);
    const pos = (host.scrollTop / maxScroll) * (track - len);
    bar.el.style.top = `${r.top + GAP + Math.max(0, pos)}px`;
    bar.el.style.height = `${len}px`;
    bar.el.style.left = `${r.right - THICK - GAP}px`;
    bar.el.style.width = `${THICK}px`;
  }
}

/** 亚像素/边框会让 scrollWidth 比 clientWidth 多 1～2px，不当成可横滚。 */
const H_SLOP = 8;

function needsH(host: Element): boolean {
  const cs = getComputedStyle(host);
  if (cs.overflowX === "hidden" || cs.overflowX === "clip") return false;
  return host.scrollWidth > host.clientWidth + H_SLOP;
}
function needsV(host: Element): boolean {
  return host.scrollHeight > host.clientHeight + 1;
}

/**
 * 这次滚动有没有真的改到这个方向。
 *
 * scroll 事件不带轴向。思考正文只在长高，但 scrollWidth 偶发多 1px，
 * 旧逻辑会把同一次纵向滚动也画成底边横条，然后 1 秒淡出 ——
 * 就是「思考时底部拖动条一会出现一会消失」。
 */
function axisMoved(host: Element, horizontal: boolean): boolean {
  const el = host as HTMLElement;
  const key = horizontal ? "sbScrollLeft" : "sbScrollTop";
  const now = horizontal ? el.scrollLeft : el.scrollTop;
  const raw = el.dataset[key];
  el.dataset[key] = String(now);
  if (raw === undefined) {
    /*
     * 第一次见到这个容器时，位置已经是滚动后的值，没有「之前」。
     * 纵向必须当成滚过 —— 门禁只滚一次轮子，不出条就是回归。
     * 横向 scrollLeft 仍是 0，说明这次不是横滚，不要画底边条。
     */
    return horizontal ? now !== 0 : true;
  }
  return Math.abs(now - Number(raw)) > 0.5;
}

function onScroll(e: Event) {
  const host = e.target;
  if (!(host instanceof Element)) return;

  const dirs: boolean[] = [];
  if (needsV(host) && axisMoved(host, false)) dirs.push(false);
  if (needsH(host) && axisMoved(host, true)) dirs.push(true);
  if (dirs.length === 0) return;

  for (const horizontal of dirs) {
    const bar = ensureBar(host, horizontal);
    place(bar, host, horizontal);
    bar.el.classList.add("visible");
    if (bar.timer) window.clearTimeout(bar.timer);
    /**
     * 停手后淡出。用 opacity 过渡（CSS 里 .28s）而不是直接移除节点，
     * 这样连读滚动时不会闪。
     */
    bar.timer = window.setTimeout(() => {
      bar.el.classList.remove("visible");
    }, IDLE_MS);
  }
}

/** 窗口尺寸变化时，浮条位置要跟着重算（容器位置变了）。 */
function onResize() {
  for (const [host, bar] of bars) {
    if (!bar.el.classList.contains("visible")) continue;
    place(bar, host, bar.el.dataset.axis === "h");
  }
}

export function initAutoHideScrollbar(): () => void {
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("resize", onResize);

  return () => {
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onResize);
    for (const bar of bars.values()) bar.el.remove();
    bars.clear();
  };
}
