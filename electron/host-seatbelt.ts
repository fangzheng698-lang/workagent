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
