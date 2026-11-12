/**
 * 主题三档：跟随系统 / 浅色 / 深色。
 *
 * ## 三档而不是两档
 *
 * 只有"浅/深"一个开关时，用户的真实诉求表达不了：
 *   · 白天在办公室想让应用跟着系统走（系统到晚上自动转深色）；
 *   · 做设计校对时要**锁死**浅色，哪怕系统已经入夜 —— 否则颜色不准；
 *   · 演示投屏时要锁死深色。
 *
 * 所以 `auto` 是默认档，另外两档是"显式压过系统"。这三档在 CSS 侧分别对应：
 *   无 `data-theme` 属性 / `data-theme="light"` / `data-theme="dark"`
 * （见 styles.css 顶部的令牌层）。
 *
 * ## 为什么存 localStorage 而不是 settings.json
 *
 * 主题必须在**首屏渲染之前**生效。settings.json 要走主进程 IPC，
 * 异步回来时页面已经画了一帧白底 —— 暗色用户会看到明显闪白。
 * localStorage 是同步读的，能在 `main.tsx` 第一行就用上。
 *
 * 代价是主题不同步到云端 / 换机不跟随。这个取舍是有意的：
 * 主题是纯本地观感偏好，同步它带来的复杂度（冲突合并、迁移）
 * 远超收益。
 *
 * ## 作用点为什么是 `html` 的 data-theme
 *
 * 只有一个属性，没有逐元素的 class 开关。这样：
 *   · 切换是常数时间（改一个属性 + 重绘），不受元素数量影响；
 *   · 组件内部完全不需要知道当前主题；
 *   · 截图对比 / 门禁可以直接断言 `documentElement.dataset.theme`。
 */

export const THEME_STORAGE_KEY = "cortex:theme";
export const THEME_MODES = ["auto", "light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];
export const DEFAULT_THEME: ThemeMode = "auto";

/** 深色媒体查询的 query 字符串（跟随系统时用它）。 */
export const DARK_QUERY = "(prefers-color-scheme: dark)";

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === "string" && (THEME_MODES as readonly string[]).includes(value);
}

/** 脏值一律回落 auto，不抛错 —— 设置文件被手改坏不该白屏。 */
export function normalizeThemeMode(value: unknown): ThemeMode {
  return isThemeMode(value) ? value : DEFAULT_THEME;
}

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };
type RootLike = { dataset: Record<string, string | undefined> };

export function readThemeMode(storage: StorageLike | null | undefined): ThemeMode {
  try {
    return normalizeThemeMode(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

/**
 * 算出「最终该用哪套配色」。
 *
 * `auto` 时由系统偏好决定。这个纯函数是门禁的断言对象 ——
 * 它把"三档 × 系统偏好"的六种组合固定下来，不依赖真实浏览器。
 */
export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): "light" | "dark" {
  if (mode === "light") return "light";
  if (mode === "dark") return "dark";
  return systemPrefersDark ? "dark" : "light";
}

/**
 * 把档位写到 `html[data-theme]`。
 *
 * `auto` 档**移除属性**而不是写 `data-theme="auto"` —— CSS 侧的
 * 跟随系统规则是 `html:not([data-theme="light"]):not([data-theme="dark"])`，
 * 写一个 `data-theme="auto"` 虽然也能命中，但会让"当前是否有显式选择"
 * 这件事在 DOM 上变得暧昧。移除属性 = 语义干净。
 */
export function applyTheme(mode: ThemeMode, root: RootLike): void {
  if (mode === "auto") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = mode;
  }
}

/**
 * 首屏前调用：读档位、应用、并按需订阅系统偏好变化。
 *
 * 返回清理函数（主要给测试用；生产环境整个应用生命周期只有一个实例）。
 */
export function initTheme(doc: Document = document): () => void {
  const storage = typeof localStorage === "undefined" ? null : localStorage;
  const root = doc.documentElement;
  let mode = readThemeMode(storage);
  applyTheme(mode, root);

  const mq = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia(DARK_QUERY)
    : null;

  /**
   * 系统偏好变化时不需要重算模式 —— `auto` 档下 CSS 的媒体查询自己会响应。
   * 这里监听只是为了**通知 UI 刷新显示**（设置页要显示"当前实际是深色"）。
   * 所以不在这里改 `data-theme`：auto 档下改了就变成显式选择了。
   */
  const onSystemChange = () => {
    root.dispatchEvent(
      new CustomEvent("cortex:theme-resolved", {
        detail: { mode, resolved: resolveTheme(mode, mq?.matches ?? false) },
      }),
    );
  };
  mq?.addEventListener?.("change", onSystemChange);

  return () => {
    mq?.removeEventListener?.("change", onSystemChange);
  };
}

/**
 * 切换档位并持久化，同时广播事件让 UI 同步。
 *
 * 返回实际生效的档位（脏值会被归一）。
 */
export function setThemeMode(
  mode: ThemeMode,
  options: { doc?: Document; storage?: StorageLike | null; systemPrefersDark?: boolean } = {},
): ThemeMode {
  const doc = options.doc ?? document;
  const storage = options.storage ?? (typeof localStorage === "undefined" ? null : localStorage);
  const next = normalizeThemeMode(mode);

  applyTheme(next, doc.documentElement);
  try {
    storage?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* 隐私模式写不进也不该打断渲染 */
  }

  const prefersDark = options.systemPrefersDark
    ?? (typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia(DARK_QUERY).matches
      : false);

  doc.documentElement.dispatchEvent(
    new CustomEvent("cortex:theme", {
      detail: { mode: next, resolved: resolveTheme(next, prefersDark) },
    }),
  );
  return next;
}

/** 当前实际生效的配色（供 UI 显示"跟随系统：现在深色"）。 */
export function resolvedTheme(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): "light" | "dark" {
  return resolveTheme(mode, systemPrefersDark);
}

/** 三档的界面文案。 */
export const THEME_LABEL: Record<ThemeMode, string> = {
  auto: "跟随系统",
  light: "浅色",
  dark: "深色",
};
