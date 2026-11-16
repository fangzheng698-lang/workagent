/**
 * 宿主进程里的 seatbelt 回程。
 * utilityProcess 不能自己 apply 沙箱，只能把命令交给主进程。
 */
type SeatbeltHandler = (command: string, cwd: string, cfg: unknown) => Promise<unknown>;

let handler: SeatbeltHandler | null = null;

export function bindHostSeatbelt(next: SeatbeltHandler): void {
  handler = next;
}

export function hostSeatbeltAvailable(): boolean {
  return handler != null;
}

export function requestHostSeatbelt(command: string, cwd: string, cfg: unknown): Promise<unknown> {
  if (!handler) return Promise.reject(new Error("seatbelt 回程未接通"));
  return handler(command, cwd, cfg);
}

/**
 * 内置浏览器回程。
 *
 * 视图只能建在主窗口进程。会话宿主调 cortex_browser_* 时，
 * 把工具名和参数交回主进程的 BrowserHost，结果再送回来。
 * 密码填充不走这条：密码卡还在会话进程里等界面回传。
 */
type BrowserHandler = (tool: string, ctx: { threadId: string; agentId: string | null }, args: unknown) => Promise<unknown>;

let browserHandler: BrowserHandler | null = null;

export function bindHostBrowser(next: BrowserHandler): void {
  browserHandler = next;
}

export function hostBrowserAvailable(): boolean {
  return browserHandler != null;
}

export function requestHostBrowser(
  tool: string,
  ctx: { threadId: string; agentId: string | null },
  args: unknown,
): Promise<unknown> {
  if (!browserHandler) return Promise.reject(new Error("内置浏览器回程未接通"));
  return browserHandler(tool, ctx, args);
}
