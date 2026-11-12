/**
 * 窗口状态持久化 —— 照 WorkBuddy 的真实实现移植（asar main/shell-env-async.js，
 * 2026-11-09 实证提取，非猜测）。
 *
 * WorkBuddy 原文逻辑：
 *   DEFAULT_WINDOW_WIDTH=1440, DEFAULTS={width:1440,height:900}
 *   window-state.json version=2 存 {bounds,isMaximized,isFullScreen}
 *   load：文件缺失/损坏/版本不对 → 默认尺寸在主屏居中；
 *         存的 bounds 不在任何显示器工作区内 → 居中兜底（不丢大小）。
 *   save：getNormalBounds()（最大化/全屏时不存撑满的尺寸）+ 窗口当前的
 *         isMaximized/isFullScreen。标记必须能被退出全屏清掉，不能粘住。
 *
 * 我们加的适配：
 *   - 默认高度 920（Cortex 内容区更高一点），其余对齐。
 *   - 纯几何函数（centerOnPrimary / clampBoundsToWorkArea / isVisibleOnAnyDisplay）
 *     不依赖 electron，可被门禁 esbuild 打包后真跑。
 *   - electron 依赖通过参数注入（display provider），主进程传 screen 进来。
 */

export interface WinBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  workArea: { x: number; y: number; width: number; height: number };
}

export interface WindowState {
  bounds: WinBounds;
  isMaximized: boolean;
  isFullScreen: boolean;
}

export const WINDOW_STATE_VERSION = 2;
export const DEFAULT_WINDOW_WIDTH = 1440;
export const DEFAULT_WINDOW_HEIGHT = 920;

export const DEFAULTS: WinBounds = {
  x: 0,
  y: 0,
  width: DEFAULT_WINDOW_WIDTH,
  height: DEFAULT_WINDOW_HEIGHT,
};

export interface StateFileShape {
  version: number;
  bounds: WinBounds;
  isMaximized: boolean;
  isFullScreen: boolean;
}

/** WorkBuddy：默认尺寸在主屏工作区居中。 */
export function centerBoundsOn(area: { x: number; y: number; width: number; height: number }, b: WinBounds): WinBounds {
  const width = Math.max(800, Math.min(b.width, area.width));
  const height = Math.max(600, Math.min(b.height, area.height));
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

/** WorkBuddy：bounds 与任一显示器工作区有交集即认为可见。 */
export function boundsVisibleOn(displays: DisplayLike[], b: WinBounds): boolean {
  return displays.some((d) => {
    const { x, y, width, height } = d.workArea;
    return b.x < x + width && b.x + b.width > x && b.y < y + height && b.y + b.height > y;
  });
}

/**
 * WorkBuddy clampBoundsToWorkArea：把窗口夹回指定工作区（我们用于
 * placeOnVisibleDisplay 的替代 —— 记住位置后不再每次启动强制居中，
 * 只有离屏时才动）。
 */
export function clampBoundsToWorkArea(area: { x: number; y: number; width: number; height: number }, b: WinBounds): WinBounds {
  const width = Math.min(b.width, area.width);
  const height = Math.min(b.height, area.height);
  let x = b.x;
  let y = b.y;
  if (x < area.x) x = area.x;
  if (y < area.y) y = area.y;
  if (x + width > area.x + area.width) x = area.x + area.width - width;
  if (y + height > area.y + area.height) y = area.y + area.height - height;
  return { x, y, width, height };
}

/**
 * 解析 state 文件内容（纯函数，门禁直接喂 JSON 测）。
 * 返回 null 表示"文件缺失/损坏/版本不对"，调用方走默认值。
 */
export function parseWindowState(raw: string | null | undefined): WindowState | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (rec.version !== WINDOW_STATE_VERSION) return null;
  const b = rec.bounds as Record<string, unknown> | undefined;
  if (
    !b ||
    typeof b.x !== "number" || typeof b.y !== "number" ||
    typeof b.width !== "number" || typeof b.height !== "number" ||
    !Number.isFinite(b.x) || !Number.isFinite(b.y) ||
    !Number.isFinite(b.width) || !Number.isFinite(b.height) ||
    (b as unknown as WinBounds).width <= 0 || (b as unknown as WinBounds).height <= 0
  ) {
    return null;
  }
  return {
    bounds: { x: b.x as number, y: b.y as number, width: b.width as number, height: b.height as number },
    isMaximized: rec.isMaximized === true,
    isFullScreen: rec.isFullScreen === true,
  };
}

/**
 * 加载窗口状态（对应 WorkBuddy loadWindowState）。
 * displays 由主进程注入：electron.screen.getAllDisplays()。
 */
export function resolveWindowState(
  fileContent: string | null | undefined,
  displays: DisplayLike[],
  primaryWorkArea: { x: number; y: number; width: number; height: number },
): WindowState {
  const fallback: WindowState = {
    bounds: centerBoundsOn(primaryWorkArea, DEFAULTS),
    isMaximized: false,
    isFullScreen: false,
  };
  const parsed = parseWindowState(fileContent);
  if (!parsed) return fallback;
  if (boundsVisibleOn(displays, parsed.bounds)) return parsed;
  // 离屏：保留用户上次的大小，位置回主屏居中（WorkBuddy 同款兜底）
  return {
    bounds: centerBoundsOn(primaryWorkArea, parsed.bounds),
    isMaximized: parsed.isMaximized,
    isFullScreen: parsed.isFullScreen,
  };
}

/**
 * 从 BrowserWindow 形状的对象提取要持久化的状态。
 * window 用结构化最小接口，门禁无需起真 Electron。
 *
 * isFullScreen / isMaximized 一律取窗口**当前**值。
 *
 * 2026-11-09 移植 WorkBuddy 时写反了：原文是「非关闭保存沿用文件里已有的
 * isFullScreen，只有 close（force=true）才读窗口真实状态」。我们做成了
 * 「当前不是全屏、但上次是，就继续写成 true」。macOS 绿色按钮常被 Electron
 * 报成 isFullScreen()===true，点一次这个标记就粘死：用户缩回普通窗口再关，
 * close 仍按「曾经全屏」落盘，下次启动 ready-to-show 再 setFullScreen(true)。
 * 实测 window-state.json 停在 isFullScreen:true + 普通 bounds，日志三次都是
 * 先按 1104x728 出来、约 150ms 后被拉成全屏。
 *
 * bounds 仍取 getNormalBounds()：全屏/最大化时不把撑满的尺寸写进去，
 * 退出后恢复的是窗口本身的大小。
 */
export interface SaveableWindow {
  isDestroyed(): boolean;
  getNormalBounds(): WinBounds;
  isMaximized(): boolean;
  isFullScreen(): boolean;
}

export function extractWindowState(win: SaveableWindow): StateFileShape | null {
  if (win.isDestroyed()) return null;
  return {
    version: WINDOW_STATE_VERSION,
    bounds: win.getNormalBounds(),
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
  };
}
