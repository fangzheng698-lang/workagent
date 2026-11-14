/**
 * runtime-proxy.ts —— PiRuntime 的进程代理（主进程侧）。
 *
 * ## 角色（ADR-0017）
 *
 * main.ts 原来直接持有 PiRuntime 实例。会话隔离后每个活跃会话活在
 * 自己的 utilityProcess 里，主进程拿到的这份代理对外**长得很像
 * PiRuntime**（同名方法、同名 getter），内部把调用转成 JSON 过
 * MessagePort 发给宿主进程，Promise 等回包。
 *
 * 事件方向相反：宿主 emit → MessagePort → 这里的 eventSink（由
 * main.ts 的 pushFrom 注入）→ renderer。对 main.ts 是透明的。
 *
 * ## 为什么方法不逐个声明签名
 *
 * main.ts 对 runtime 的调用面有 ~70 个方法（prompt/abort/steer/
 * setPolicy/__debugGate/…），逐个搬签名等于把 pi-runtime.ts 的
 * 公共接口复制一份，之后每加一个方法都要改两处。这里用
 * Record<string, unknown> 的动态转发 + 调用点局部类型收窄代替：
 * 代理对外类型是 `RuntimeLike`，新增方法零成本透传。
 */

import type { UtilityProcess } from "electron";
import type { RuntimeEvent, TrustLevel } from "./pi-runtime.js";

export interface RuntimeHostInfo {
  workspace: string;
  modelName?: string;
  conversationKey: string;
  conversationId: string;
}

type HostOutMessage =
  | { t: "ready"; id: string; info: RuntimeHostInfo }
  | { t: "result"; id: string; seq: number; ok: boolean; value?: unknown }
  | { t: "event"; id: string; event: RuntimeEvent }
  | { t: "fatal"; id?: string; message: string };

/** main.ts 需要同步读的属性（原 PiRuntime getter）。 */
export interface RuntimeLike {
  readonly workspace: string;
  readonly modelName: string | undefined;
  readonly hasSession: boolean;
  readonly currentTrust: TrustLevel;
  conversationKey(): string;
  currentConversationId(): string;
  /** 同步调用转发；返回 Promise，调用点 await。 */
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  /** 宿主进程退出（崩溃或被杀）时回调。 */
  onExit(handler: (code: number) => void): void;
  /** 关闭宿主进程（不等待 dispose 回包）。 */
  kill(): void;
  /** 宿主是否还活着。 */
  alive(): boolean;
  /** 当前未回包的请求数（供诊断）。 */
  inflight(): number;
}

/**
 * main.ts 全文 70+ 处旧式直调（prompt/abort/dispose/sessionBusy/…）。
 * 代理逐个实现等于复制接口；索引签名让旧代码零改动落到 call()。
 *
 * 值类型 any：进程边界的一次性豁免，集中在这一行，注释说明原因
 * （调用面 70+ 方法逐个声明签名 = 复制 pi-runtime.ts 公共接口，
 * 之后每加一个方法都要改两处）。调用点仍受 tsc strict 其余约束。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RuntimeHost = RuntimeLike & {
  [method: string]: any;
};

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** 报错时带上方法名：宿主只回一句「宿主未初始化」，不带方法名无法定位。 */
  method?: string;
}

/** 长任务（prompt/runMultiAgentTask）没有天然回包点，走事件收尾。 */
const LONG_METHODS = new Set(["prompt", "runMultiAgentTask", "runMemoryExtract"]);
const CALL_TIMEOUT_MS = 12 * 60 * 60 * 1000; // 长任务上限，即一天内有效

export function spawnRuntimeProxy(proc: UtilityProcess, id: string, onClose: (code: number) => void): RuntimeLike {
  const pending = new Map<number, PendingCall>();
  let seq = 0;
  let exited = false;
  let info: RuntimeHostInfo | null = null;
  const exitHandlers: Array<(code: number) => void> = [onClose];

  proc.on("message", (raw: unknown) => {
    const msg = raw as HostOutMessage;
    switch (msg.t) {
      case "ready": {
        info = msg.info;
        return;
      }
      case "result": {
        const p = pending.get(msg.seq);
        if (!p) return;
        pending.delete(msg.seq);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(`${String(msg.value ?? "宿主调用失败")}${p.method ? `（method=${p.method}）` : ""}`));
        return;
      }
      case "event": {
        eventSink?.(msg.event);
        return;
      }
      case "fatal": {
        eventSink?.({
          type: "error",
          message: `[session-host] ${msg.message}`,
        } as RuntimeEvent);
        return;
      }
      default:
        return;
    }
  });

  /**
   * UtilityProcess 自带 message 通道（postMessage / on("message")），
   * 不需要 MessagePortMain 握手，也无 start() 调用。
   */

  let eventSink: ((e: RuntimeEvent) => void) | null = null;

  const proxy: RuntimeLike = {
    get workspace() {
      return info?.workspace ?? "";
    },
    get modelName() {
      return info?.modelName;
    },
    get hasSession() {
      return !exited && info != null;
    },
    get currentTrust(): TrustLevel {
      /** trust 在宿主侧生效；主进程不再同步持有，代理回显构造值。 */
      return (proxy as unknown as { _trust: TrustLevel })._trust ?? "partial";
    },
    conversationKey() {
      return info?.conversationKey ?? "";
    },
    currentConversationId() {
      return info?.conversationId ?? "";
    },
    call<T>(method: string, ...args: unknown[]): Promise<T> {
      if (exited) return Promise.reject(new Error("宿主进程已退出"));
      const mySeq = ++seq;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(mySeq);
          reject(new Error(`宿主调用超时：${method}`));
        }, CALL_TIMEOUT_MS);
        pending.set(mySeq, {
          resolve: (v) => resolve(v as T),
          reject,
          timer,
          method,
        });
        try {
          proc.postMessage({ t: "call", id, seq: mySeq, method, args });
        } catch (err) {
          pending.delete(mySeq);
          clearTimeout(timer);
          reject(err as Error);
        }
      });
    },
    onExit(handler) {
      exitHandlers.push(handler);
    },
    kill() {
      if (exited) return;
      exited = true;
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error("宿主进程被终止"));
      }
      pending.clear();
      try {
        proc.kill();
      } catch {
        /* 已退出 */
      }
      /* exit 事件统一走 proc.on("exit") 注册的处理器，这里不重复触发 */
    },
    alive() {
      return !exited;
    },
    inflight() {
      return pending.size;
    },
  };

  /**
   * 宿主进程退出（崩溃 / kill / dispose 自退）统一在这里收敛：
   * flush 掉所有未回包请求，触发 main.ts 的 onClose 清理 parked。
   */
  proc.on("exit", (code: number) => {
    exited = true;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error("宿主进程已退出"));
    }
    pending.clear();
    for (const h of exitHandlers) h(code);
  });

  /** main.ts 通过 setEventSink 注入渲染层转发函数。 */
  (proxy as unknown as { setEventSink(fn: (e: RuntimeEvent) => void): void }).setEventSink = (fn) => {
    eventSink = fn;
  };

  void LONG_METHODS; // 长任务也走 call()：宿主侧 await 完成才回包，语义一致
  return proxy;
}

/** 由 main.ts 注入（避免 proxy 直接 import main）。 */
export function attachProxyEventSink(proxy: RuntimeLike, fn: (e: RuntimeEvent) => void): void {
  (proxy as unknown as { setEventSink(fn: (e: RuntimeEvent) => void): void }).setEventSink(fn);
}
