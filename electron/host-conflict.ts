/**
 * 宿主 → 主进程的写冲突查询回程（多会话治理 P3 后行项）。
 *
 * 与 host-seatbelt 同构：宿主进程里跑的 pi-runtime 要做**强制隔离**
 * 判定，可"别的会话共享了哪个仓库"这件事只有主进程知道（全部会话的
 * 登记表在 main）。照 seatbelt 的模式：session-host 绑定回程发送器，
 * runtime 调 querySharedRepo，答案经 proxy 的 conflict-query 通道回来。
 *
 * 直连实例（runtime 就在主进程里）不走这条通道——main 直接
 * rt.setConflictResolver(fn) 注入本地闭包，零回程开销。
 */

export interface ConflictAnswer {
  conflict: boolean;
  /** 与本会话共持仓库根的其他会话 id（提示里点名用）。 */
  others: string[];
  /** 归一化后的仓库根（trace/审计里回答"凭什么说冲突"）。 */
  repoRoot: string;
}

type ConflictHandler = (cwd: string) => Promise<ConflictAnswer | null>;

let handler: ConflictHandler | null = null;

export function bindHostConflictQuery(next: ConflictHandler): void {
  handler = next;
}

export function hostConflictAvailable(): boolean {
  return handler != null;
}

/** 回程未接通 / 主进程判定失败 → null（调用方按"无冲突"继续，fail-open）。 */
export async function querySharedRepo(cwd: string): Promise<ConflictAnswer | null> {
  if (!handler) return null;
  try {
    return await handler(cwd);
  } catch {
    return null;
  }
}
