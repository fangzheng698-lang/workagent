/**
 * screencast 帧率控制（移植 OpenBot browser-screencast-pacing.ts）。
 *
 * 页面决定自己画多快：静止页面什么都不画，视频/动画页面能画多快画多快。
 * 观看者从 ~30fps 之上得不到任何收益，这里把多余的帧拦在链路和
 * 解码器之外。最新的帧总是替换被持有的那帧；页面安静后持有的帧
 * 仍会发出——视图不会停在一张"页面已经停止变化"的旧画面上。
 */

/** 30fps：低于屏幕刷新率，高于人眼追随极限。 */
const SCREENCAST_MINIMUM_FRAME_INTERVAL_MS = 33;

export interface FramePacer<T> {
  /** 接收最新一帧：立即发出，或持有到间隔期满。 */
  offer: (frame: T) => void;
  /** 丢弃持有帧与定时器。 */
  stop: () => void;
}

export function createFramePacer<T>(
  emit: (frame: T) => void,
  minimumIntervalMs: number = SCREENCAST_MINIMUM_FRAME_INTERVAL_MS,
): FramePacer<T> {
  let lastEmittedAt = Number.NEGATIVE_INFINITY;
  let held: T | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const release = (): void => {
    timer = undefined;
    const frame = held;
    held = undefined;
    if (frame === undefined) return;
    lastEmittedAt = Date.now();
    emit(frame);
  };

  return {
    offer(frame) {
      const wait = minimumIntervalMs - (Date.now() - lastEmittedAt);
      if (wait <= 0 && timer === undefined) {
        lastEmittedAt = Date.now();
        emit(frame);
        return;
      }
      held = frame;
      if (timer === undefined) timer = setTimeout(release, wait);
    },
    stop() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      held = undefined;
    },
  };
}
