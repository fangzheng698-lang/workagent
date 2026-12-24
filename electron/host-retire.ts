/**
 * host-retire.ts —— 宿主退役协议的可测核心。
 *
 * ## 为什么存在
 *
 * 「并行退役全部 ModelRuntime」本来内联在 session-host 的消息处理器里，
 * 但宿主入口依赖 Electron utilityProcess 的 parentPort，node 单测够不着。
 * 抽成零依赖纯函数，dispose / SIGTERM 两条路径共用同一份实现，
 * 语义只写一遍、测试只写一遍。
 *
 * ## 语义（对齐 pi ≥1.11 #11692）
 *
 *   - **并行**：每条 dispose 独立跑，wall ≈ 最慢一条，不是求和——
 *     串行 N 条 × 5s 会把退出协议拖死；
 *   - **逐条自守**：一条凭据写 reject / 同步 throw，别的会话照样退役；
 *   - **占位自守**：init 窗口里 runtime 可能是 undefined 占位
 *     （sessions.set 与 start() 完成之间），绝不能同步 TypeError 毁掉整批——
 *     否则落进 uncaughtException 裸退，一条 ModelRuntime 都没退役。
 *
 * 等待上限不在这里做：调用方按自己的时序包 race（SIGTERM 3s、
 * dispose 路径靠 PiRuntime.dispose 内部的 5s 界）。
 */

export interface RetireableRuntime {
  dispose(): Promise<void> | void;
}

/** 结构最小化：LiveSession / 任何带（可能缺）dispose 的 runtime 都能用。 */
export interface RetireableSession {
  runtime?: RetireableRuntime;
}

export interface RetireResult {
  /** 参与退役的会话总数（含占位/失败的）。 */
  total: number;
  /** dispose 抛错/同步抛的条数——主进程诊断要知道「没退干净」有几条。 */
  failed: number;
}

export async function disposeAllSessions(
  sessions: Map<string, RetireableSession>,
): Promise<RetireResult> {
  let failed = 0;
  await Promise.all(
    [...sessions.values()].map(async (live) => {
      try {
        await live.runtime?.dispose?.();
      } catch {
        failed++;
      }
    }),
  );
  return { total: sessions.size, failed };
}
