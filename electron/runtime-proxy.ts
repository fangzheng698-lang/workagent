/**
 * runtime-proxy.ts —— PiRuntime 的进程代理（主进程侧）。
 *
 * ## 角色（ADR-0017）
 *
 * main.ts 原来直接持有 PiRuntime 实例。ADR-0018 后多条会话共享
 * 一个 utilityProcess，主进程仍按会话各拿一份代理。代理对外
 * **长得很像 PiRuntime**（同名方法、同名 getter），内部把调用转成
 * JSON 过 MessagePort 发给宿主，并带上本条会话的 id。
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
  | { t: "fatal"; id?: string; message: string }
  | { t: "seatbelt"; id?: string; seq: number; command: string; cwd: string; cfg: unknown }
  | { t: "conflict-query"; id?: string; seq: number; cwd: string }
  | {
      t: "browser";
      id?: string;
      seq: number;
      tool: string;
      ctx: { threadId: string; agentId: string | null };
      args: unknown;
    }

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
  /** 测试口：让整份宿主进程退出，用来验证崩溃恢复。 */
  crashHost(): void;
  /** 关闭宿主进程（不等待 dispose 回包）。 */
  kill(): void;
  /**
   * 关应用：请宿主退役全部 ModelRuntime 后自退。
   *
   * 发 `{ t: "dispose" }`（宿主级消息，不走 seq/pending——宿主退役完
   * exit(0)，回包无人认领会被路由丢弃）。不等待回包：退出时序由
   * main.ts 的 before-quit 宽限期负责，超时由 Electron 的 SIGTERM 兜底。
   */
  disposeHost(): void;
  /** 宿主是否还活着。 */
  alive(): boolean;
  /** 当前未回包的请求数（供诊断）。 */
  inflight(): number;
}

/**
 * 索引签名只骗过 tsc，运行时并不会生成方法。
 *
 * `runtime.compact()` 在类型上合法，代理对象上却是 undefined，
 * 一点就抛 `runtime?.compact is not a function`。宿主方法一律走
 * `runtime.call("方法名", ...参数)`。代理自己真正挂上的只有
 * RuntimeLike 里那几个（call / alive / kill / conversationKey / …）。
 *
 * 值类型 any：进程边界的一次性豁免，集中在这一行。
 * 调用点仍受 tsc strict 其余约束。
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

const seatbeltClaimed = new Set<string>();
const browserClaimed = new Set<string>();
const conflictClaimed = new Set<string>();

/**
 * 写冲突查询 handler（强制隔离判定）：宿主发来 {t:"conflict-query",
 * id, seq, cwd}，主进程按会话登记表算「cwd 所在仓库是否与其他存活
 * 会话共持」，回 conflict-query-result。handler 由 main 注册——
 * 模块级单份即可：判定需要的会话全集在 main，与具体 proxy 无关。
 */
let conflictQueryHandler: ((convId: string, cwd: string) => Promise<unknown>) | null = null;

export function setProxyConflictQueryHandler(
  fn: ((convId: string, cwd: string) => Promise<unknown>) | null,
): void {
  conflictQueryHandler = fn;
}

/**
 * 治理事件观察口（多会话治理 P1/P2 的地基）。
 *
 * 收件箱登记与任务变更推送必须独立于渲染转发 sink：停放会话的
 * render sink 会被 setEventSink(null) 停掉（省带宽、防重放污染），
 * 但审批卡与后台任务恰恰发生在停放期间——观察口不能跟着断流。
 * main.ts 注册一次，全部代理共享；key 是宿主登记键（带项目前缀）。
 */
type GovernanceSink = (key: string, e: RuntimeEvent) => void;
let governanceSink: GovernanceSink | null = null;
export function setGovernanceEventSink(fn: GovernanceSink | null): void {
  governanceSink = fn;
}

/** 与 session-host.ts 的 GOVERNANCE_EVENT_TYPES 保持同一份清单。 */
const GOVERNANCE_EVENT_TYPES = new Set(["approval-request", "approval-resolved", "bg-tasks-changed", "trace-updated"]);

/** 每条代理的回包序号从不同区间起，避免共享端口上 seq 撞车。 */
let proxySeqBase = 1;
function nextProxySeqBase(): number {
  const base = proxySeqBase;
  proxySeqBase += 1_000_000;
  return base;
}

async function runSeatbeltOnMain(command: string, cwd: string, cfg: unknown): Promise<unknown> {
  const { runInSandbox } = await import("./core/sandbox-exec.js");
  return runInSandbox(command, cwd, cfg as never);
}

async function runBrowserOnMain(
  tool: string,
  ctx: { threadId: string; agentId: string | null },
  args: unknown,
): Promise<unknown> {
  const { runInAppBrowserTool } = await import("./pi-runtime.js");
  return runInAppBrowserTool(tool, ctx, args);
}

export function spawnRuntimeProxy(
  proc: UtilityProcess,
  id: string,
  onClose: (code: number) => void,
  opts?: { sharedExit?: boolean },
): RuntimeLike {
  const pending = new Map<number, PendingCall>();
  let seq = nextProxySeqBase();
  let exited = false;
  /*
   * 共享宿主的 ready 只发给正在看的那条代理。
   * 切走的代理收不到它，conversationKey 会一直是空，
   * 按会话 id 找回来就失败。spawn 时的 id 就是这条的键，先记上。
   */
  let info: RuntimeHostInfo | null = opts?.sharedExit
    ? { workspace: "", conversationKey: id, conversationId: id.split("::").pop() || id }
    : null;
  const exitHandlers: Array<(code: number) => void> = [onClose];

  proc.on("message", (raw: unknown) => {
    const msg = raw as HostOutMessage;
    /**
     * 共享宿主时，一条 MessagePort 上会混着别的会话的回包。
     * 没有 id 的 fatal 是进程级的，仍要让每条代理看见。
     */
    /*
     * 共享宿主只有一条端口，后建的会话回包也会送到先建的代理。
     * 不能只在 sharedExit 时过滤：先建的那条没有这个标记，
     * 别人的 ready 会把它的 conversationKey 盖掉，按 id 就找不到它。
     */
    if (msg.id != null && msg.id !== "" && msg.id !== id && msg.t !== "fatal") return;
    switch (msg.t) {
      case "ready": {
        /*
         * ready 只用来填 workspace / model。会话键以 spawn 时的 id 为准。
         * 共享端口上若这条过滤被绕过，照单全收会把别的会话键盖到当前代理上。
         */
        const pinned = info?.conversationKey || id;
        info = { ...msg.info, conversationKey: pinned, conversationId: pinned.split("::").pop() || pinned };
        return;
      }
      case "result": {
        /*
         * 共享宿主的 seq 是每条代理各自从 1 数的。
         * 两条会话同时在等回包时，seq 会撞上，先到的 result 会被另一条代理吃掉。
         * 回包已经按会话 id 滤过，这里再只收自己发出去的序号。
         */
        if (!pending.has(msg.seq)) return;
        const p = pending.get(msg.seq);
        if (!p) return;
        pending.delete(msg.seq);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(`${String(msg.value ?? "宿主调用失败")}${p.method ? `（method=${p.method}）` : ""}`));
        return;
      }
      case "event": {
        const eventType = (msg.event as { type?: string } | null)?.type;
        const isGovernance = eventType != null && GOVERNANCE_EVENT_TYPES.has(eventType);
        /* 治理事件先进观察口：与渲染转发解耦，停放期间也要到达。
         * 宿主侧对治理事件不缓冲，proxy 这里就是唯一的实时通路。 */
        if (isGovernance) governanceSink?.(msg.id ?? id, msg.event);
        if (eventsMuted || !eventSink) {
          /* 治理事件不进静音缓冲：观察已经发生，重放只会重复登记；
           * 渲染层卡面由 replayPendingApprovals 重建，不靠事件重放。 */
          if (!isGovernance) mutedBuffer.push(msg.event);
          return;
        }
        eventSink(msg.event);
        return;
      }
      case "seatbelt": {
        const claim = `${msg.id ?? ""}:${msg.seq}`;
        if (seatbeltClaimed.has(claim)) return;
        seatbeltClaimed.add(claim);
        void runSeatbeltOnMain(msg.command, msg.cwd, msg.cfg).then(
          (value) => {
            try {
              proc.postMessage({ t: "seatbelt-result", id: msg.id, seq: msg.seq, ok: true, value });
            } catch { /* 端口已关 */ }
          },
          (err: Error) => {
            try {
              proc.postMessage({ t: "seatbelt-result", id: msg.id, seq: msg.seq, ok: false, value: err.message });
            } catch { /* 端口已关 */ }
          },
        );
        return;
      }
      case "browser": {
        const claim = `${msg.id ?? ""}:${msg.seq}`;
        if (browserClaimed.has(claim)) return;
        browserClaimed.add(claim);
        void runBrowserOnMain(msg.tool, msg.ctx, msg.args).then(
          (value) => {
            try {
              proc.postMessage({ t: "browser-result", id: msg.id, seq: msg.seq, ok: true, value });
            } catch { /* 端口已关 */ }
          },
          (err: Error) => {
            try {
              proc.postMessage({ t: "browser-result", id: msg.id, seq: msg.seq, ok: false, value: err.message });
            } catch { /* 端口已关 */ }
          },
        );
        return;
      }
      case "conflict-query": {
        const claim = `${msg.id ?? ""}:${msg.seq}`;
        if (conflictClaimed.has(claim)) return;
        conflictClaimed.add(claim);
        const handler = conflictQueryHandler;
        if (!handler) {
          try {
            proc.postMessage({ t: "conflict-query-result", id: msg.id, seq: msg.seq, ok: true, value: null });
          } catch { /* 端口已关 */ }
          return;
        }
        void handler(String(msg.id ?? ""), String(msg.cwd ?? "")).then(
          (value) => {
            try {
              proc.postMessage({ t: "conflict-query-result", id: msg.id, seq: msg.seq, ok: true, value });
            } catch { /* 端口已关 */ }
          },
          (err: Error) => {
            try {
              proc.postMessage({ t: "conflict-query-result", id: msg.id, seq: msg.seq, ok: false, value: err.message });
            } catch { /* 端口已关 */ }
          },
        );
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
  /**
   * 停放后宿主仍会按 id 推事件，直到 eventSinkOff 抵达。
   * 这段窗口里的事件不能打进当前画面，也不能丢掉：
   * 宿主已经发出去了，不会再放进自己的缓冲。
   */
  let eventsMuted = false;
  const mutedBuffer: RuntimeEvent[] = [];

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
    crashHost() {
      if (exited) return;
      try {
        proc.postMessage({ t: "crash", id });
      } catch {
        /* 端口已关 */
      }
    },
    /**
     * 关应用：请宿主退役全部 ModelRuntime 后自退。
     *
     * 发 `{ t: "dispose" }`（宿主级消息，不走 seq/pending——宿主退役完
     * exit(0)，回包无人认领会被路由丢弃）。不等待回包：退出时序由
     * main.ts 的 before-quit 宽限期负责，超时由 Electron 的 SIGTERM 兜底。
     */
    disposeHost() {
      if (exited) return;
      try {
        proc.postMessage({ t: "dispose" });
      } catch {
        /* 端口已关 */
      }
    },
    kill() {
      if (exited) return;
      exited = true;
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error("宿主进程被终止"));
      }
      pending.clear();
      if (opts?.sharedExit) {
        /**
         * 共享宿主：杀掉这一条不等于杀掉进程。
         * 只通知宿主 drop 这个 id；进程退出由关应用的 dispose 负责。
         */
        try {
          proc.postMessage({ t: "drop", id });
        } catch {
          /* 端口已关 */
        }
        for (const h of exitHandlers) h(0);
        return;
      }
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
    if (exited && opts?.sharedExit) return;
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
    /**
     * 共享宿主的 MessagePort 是进程级的。停放如果只清本地 sink，
     * 宿主仍会把后台会话的事件 post 过来，别的代理会按 id 丢掉，
     * 但这条代理自己的 sink 一旦被重新接上就会把积压打进当前画面。
     * 空 sink = 停发；非空 = 接回并让宿主把缓冲补上。
     */
    const turningOn = fn != null;
    eventsMuted = !turningOn;
    if (turningOn) {
      const raced = mutedBuffer.splice(0);
      for (const ev of raced) fn(ev);
    }
    if (exited) return;
    try {
      proc.postMessage({ t: turningOn ? "eventSinkOn" : "eventSinkOff", id });
    } catch {
      /* 端口已关：事件本来也到不了 */
    }
  };

  void LONG_METHODS; // 长任务也走 call()：宿主侧 await 完成才回包，语义一致
  return proxy;
}

/** 由 main.ts 注入（避免 proxy 直接 import main）。 */
export function attachProxyEventSink(proxy: RuntimeLike, fn: (e: RuntimeEvent) => void): void {
  (proxy as unknown as { setEventSink(fn: (e: RuntimeEvent) => void): void }).setEventSink(fn);
}
