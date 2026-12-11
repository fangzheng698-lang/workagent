/**
 * 聊天字号档 + 阅读列宽。对照 WorkBuddy app-core / contexts，不是窗口 zoom。
 *
 * 字号：Cmd/Ctrl +/-/0 在 6 档间切换，默认第 1 档。
 *   根字号表 et = {1:16, 2:17.143, 3:18.286, 4:20.571, 5:22.857, 6:26.286}
 *   偏移表 j  = {1:-1, 2:0, 3:1, 4:2, 5:3, 6:4}
 *   正文是根的 0.933em（第 2 档 = 16px，对齐豆包 samantha 正文）。
 *   侧栏、工具卡不跟这张表走。
 *
 * 列宽：computeDynamicChatContentWidth(containerWidth)
 *   <=1200 → 832；<=1600 → 65%；<=2000 → 60%；否则 min(55%, 1400)。
 * 用户拖过阅读列（--conv-max）时，拖拽值优先，本模块不覆盖。
 */

export const FONT_SIZE_STORAGE_KEY = "cortex:font-size-level";
/** 2026-12-11 用户反馈默认第 2 档偏大，降到第 1 档（正文 15px）。Cmd+0 重置到这一档。 */
export const DEFAULT_FONT_SIZE_LEVEL = 1;
export const FONT_SIZE_LEVELS = [1, 2, 3, 4, 5, 6] as const;
export type FontSizeLevel = (typeof FONT_SIZE_LEVELS)[number];

/** WorkBuddy et。单位 px，写到 --cb-md-root。 */
export const FONT_SIZE_ROOT_PX: Record<FontSizeLevel, number> = {
  1: 16,
  2: 17.143,
  3: 18.286,
  4: 20.571,
  5: 22.857,
  6: 26.286,
};

/** WorkBuddy j。写到 --cb-font-size-offset，并 clamp 到 [-1, 2]。 */
export const FONT_SIZE_OFFSET: Record<FontSizeLevel, number> = {
  1: -1,
  2: 0,
  3: 1,
  4: 2,
  5: 3,
  6: 4,
};

/**
 * 豆包 samantha 正文比例。16 / 17.143。
 * 根字号档仍是 WorkBuddy 的 6 档表，只把「正文相对根」从 0.875（15px）
 * 收到豆包默认 16px。行高 1.75 写在 CSS，不进这张表。
 */
export const BODY_EM = 0.933;

export function isFontSizeLevel(value: unknown): value is FontSizeLevel {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 6;
}

export function normalizeFontSizeLevel(value: unknown): FontSizeLevel {
  const n = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE_LEVEL;
  return Math.min(6, Math.max(1, Math.round(n))) as FontSizeLevel;
}

export function bodyPx(level: FontSizeLevel): number {
  return FONT_SIZE_ROOT_PX[level] * BODY_EM;
}

/** WorkBuddy clamp(-1, offset, 2)。第 5/6 档的 UI 偏移不再继续加。 */
export function clampedOffset(level: FontSizeLevel): number {
  return Math.min(2, Math.max(-1, FONT_SIZE_OFFSET[level]));
}

export function computeDynamicChatContentWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 832;
  /*
   * 窄窗（≤1200）不再固定 832，改撑到 92%：内容区 ~1080px 时 832px 列
   * 两侧各剩 120px+ 空白（2026-11-12 用户截图："大片空白"），而 92%
   * 只留 ~43px 呼吸边，与底部 composer / 审批卡同宽对齐。
   * 832 下限保住极窄窗口下的最小阅读列；宽窗档位与 WorkBuddy 原版一致。
   */
  if (containerWidth <= 1200) return Math.max(832, Math.round(containerWidth * 0.92));
  if (containerWidth <= 1600) return containerWidth * 0.65;
  if (containerWidth <= 2000) return containerWidth * 0.6;
  return Math.min(containerWidth * 0.55, 1400);
}

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };
type StyleTarget = { setProperty(name: string, value: string): void; removeProperty(name: string): void };

export function readFontSizeLevel(storage: StorageLike | null | undefined): FontSizeLevel {
  try {
    return normalizeFontSizeLevel(storage?.getItem(FONT_SIZE_STORAGE_KEY));
  } catch {
    return DEFAULT_FONT_SIZE_LEVEL;
  }
}

export function applyFontSize(
  level: FontSizeLevel,
  target: StyleTarget,
  storage?: StorageLike | null,
): void {
  const root = FONT_SIZE_ROOT_PX[level];
  const offset = clampedOffset(level);
  target.setProperty("--cb-md-root", `${root}px`);
  target.setProperty("--cb-font-size-offset", String(offset));
  target.setProperty("--cb-font-size-offset-global", String(FONT_SIZE_OFFSET[level]));
  target.removeProperty("zoom");
  try {
    storage?.setItem(FONT_SIZE_STORAGE_KEY, String(level));
  } catch {
    /* 隐私模式写不进也不该打断渲染 */
  }
}

export function stepFontSizeLevel(level: FontSizeLevel, delta: number): FontSizeLevel {
  return normalizeFontSizeLevel(level + delta);
}

const FONT_KEYS = new Set(["-", "+", "=", "0"]);
const FONT_CODES = new Set(["Minus", "Equal", "Digit0"]);

/**
 * 输入框、搜索框里不抢 +/-/0。⌘F 是会话搜索，也不进字号档。
 * 对齐 WorkBuddy：capture、忽略 alt、Shift+- 与 Shift+0 不触发。
 */
export function shouldHandleFontHotkey(event: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  code?: string;
  target?: EventTarget | null;
}): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  const key = event.key;
  if (key.toLowerCase() === "f") return false;
  const code = event.code ?? "";
  if (!FONT_KEYS.has(key) && !FONT_CODES.has(code)) return false;
  if (event.shiftKey && (key === "-" || key === "0" || code === "Minus" || code === "Digit0")) return false;
  const el = event.target as { isContentEditable?: boolean; tagName?: string } | null;
  if (!el) return true;
  const tag = (el.tagName ?? "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable) return false;
  return true;
}

export function fontHotkeyDelta(event: { key: string; code?: string }): -1 | 0 | 1 {
  const key = event.key;
  const code = event.code ?? "";
  if (key === "-" || code === "Minus") return -1;
  if (key === "+" || key === "=" || code === "Equal") return 1;
  return 0;
}

let installed = false;

/** 首屏前调用。重复调用只装一次热键。 */
export function initFontSize(doc: Document = document): () => void {
  const root = doc.documentElement;
  const storage = typeof localStorage === "undefined" ? null : localStorage;
  let level = readFontSizeLevel(storage);
  applyFontSize(level, root.style, null);

  const onKey = (event: KeyboardEvent) => {
    if (!shouldHandleFontHotkey(event)) return;
    event.preventDefault();
    const delta = fontHotkeyDelta(event);
    level = delta === 0 ? DEFAULT_FONT_SIZE_LEVEL : stepFontSizeLevel(level, delta);
    applyFontSize(level, root.style, storage);
    root.dispatchEvent(new CustomEvent("cortex:font-size", { detail: { level } }));
    window.cerebro?.broadcastAppearance?.({ kind: "font", level });
  };
  if (!installed) {
    doc.addEventListener("keydown", onKey, true);
    installed = true;
  }
  return () => {
    doc.removeEventListener("keydown", onKey, true);
    installed = false;
  };
}
