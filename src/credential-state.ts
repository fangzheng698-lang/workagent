/**
 * 凭据状态的渲染层共享状态。
 *
 * ## 为什么需要"跨组件共享"，而不是各自问一次
 *
 * 三处都要知道他不能发消息：
 *   · `CredentialGate` —— 决定拦不拦在向导页
 *   · `App` 主区      —— 跳过向导后在顶部挂一条常驻提示
 *   · 发送按钮        —— 按下去之前就该拦住，而不是发出去没反应
 *
 * 各自 `credentialStatus()` 一次会有两个问题：三次 IPC、以及**状态不同步**
 * （向导里刚配好，App 那条横幅还挂着）。所以用一个极小的订阅式 store：
 * 谁改了谁 `refresh()`，所有订阅方一起更新。
 *
 * ## 为什么不引入 zustand
 *
 * 项目里有 zustand，但这里只有一个对象、三个订阅方，用 20 行手写 store
 * 比引入模式的成本更低，也不用担心序列化/快照语义。真有第四个状态再说。
 *
 * ## 跳过为什么记在 sessionStorage
 *
 * 用户点"稍后配置"后不该在本次运行里被反复打断，但下次启动仍然要提醒
 * 一次（他可能就是忘了）。localStorage 会让提醒永久消失，比不提醒更糟。
 */

import { useCallback, useEffect, useState } from "react";
import type { CredentialReport, CredentialStatusView } from "./bridge";

/** 跳过标记的键。`CredentialGate` 与 `App` 都读它。 */
export const SETUP_SKIP_KEY = "cortex:setup-skipped";

export function readSkipped(): boolean {
  try {
    return sessionStorage.getItem(SETUP_SKIP_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSkipped(v: boolean): void {
  try {
    if (v) sessionStorage.setItem(SETUP_SKIP_KEY, "1");
    else sessionStorage.removeItem(SETUP_SKIP_KEY);
  } catch {
    /* 隐私模式写不进也不该打断渲染 */
  }
}

/**
 * 是否"确定不能发消息"。
 *
 * 只有两种肯定态算数：全空、缺项。`unreachable` / `rejected` 说明**配置在了**，
 * 只是网络或 key 问题 —— 那是"发送会报错"，不是"根本没配"，
 * 提示措辞与入口都不同（前者该去设置里换 key，后者该走向导）。
 *
 * `null`（还没查到）一律当作"能用"，不弹任何东西 —— 启动瞬间闪一条
 * "未配置模型"再消失，比不显示更让人困惑。
 */
export function isUnconfigured(status: CredentialStatusView | null | undefined): boolean {
  return !!status && (status.kind === "no-gateway" || status.kind === "partial-gateway");
}

/** 一次查询的结果，含"用户是否已选择跳过"。 */
export interface CredentialState {
  status: CredentialStatusView | null;
  report: CredentialReport | null;
  /** 用户点过"稍后配置"。 */
  skipped: boolean;
  /**
   * 该不该在界面上提示"模型未配置"。
   *
   * 与 `CredentialGate` 是否拦人是**两个判断**：门只在不跳过时拦，
   * 横幅在跳过时显示。两者都依赖 `isUnconfigured`，但展示形态相反。
   */
  shouldWarn: boolean;
  loading: boolean;
}

const EMPTY: CredentialState = {
  status: null,
  report: null,
  skipped: false,
  shouldWarn: false,
  loading: true,
};

let state: CredentialState = EMPTY;
let inFlight: Promise<CredentialReport | null> | null = null;
const listeners = new Set<(s: CredentialState) => void>();

function publish(next: Partial<CredentialState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l(state);
}

/**
 * 拉一次真实状态（不探测，冷启动不多等一个 RTT）。
 *
 * 并发去重：三个订阅方同时 mount 时只发一次 IPC。
 */
export function refreshCredentialStatus(): Promise<CredentialReport | null> {
  if (inFlight) return inFlight;
  const b = window.cerebro;
  inFlight = (async () => {
    const r = await b?.credentialStatus?.().catch(() => null) ?? null;
    if (r) {
      publish({
        report: r,
        status: r.status,
        skipped: readSkipped(),
        shouldWarn: isUnconfigured(r.status) && readSkipped(),
        loading: false,
      });
    } else {
      publish({ loading: false });
    }
    return r;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** 用户点"稍后配置"。 */
export function markSkipped(): void {
  writeSkipped(true);
  publish({ skipped: true, shouldWarn: isUnconfigured(state.status) });
}

/** 用户在向导或设置页配好了。清掉跳过标记，让下次启动重新判定。 */
export function markConfigured(): void {
  writeSkipped(false);
  publish({ skipped: false, shouldWarn: false });
}

/** 订阅共享状态。组件卸载时自动退订。 */
export function useCredentialState(): CredentialState & {
  refresh: () => Promise<CredentialReport | null>;
  skip: () => void;
  configured: () => void;
} {
  const [snap, setSnap] = useState<CredentialState>(state);

  useEffect(() => {
    listeners.add(setSnap);
    /* 订阅后再拉一次：防止"首次拉取发生在订阅之前"导致永久 loading */
    if (state.loading) void refreshCredentialStatus();
    else setSnap(state);
    return () => { listeners.delete(setSnap); };
  }, []);

  const refresh = useCallback(() => refreshCredentialStatus(), []);
  const skip = useCallback(() => markSkipped(), []);
  const configured = useCallback(() => markConfigured(), []);

  return { ...snap, refresh, skip, configured };
}
