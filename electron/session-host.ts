/**
 * session-host.ts —— 会话宿主进程（utilityProcess）入口。
 *
 * ## 为什么存在（ADR-0017，ADR-0018 修订）
 *
 * 早期以为 Pi 的 createAgentSession 会 abort 进程里别的脚本，于是
 * 一条会话一个 Node。对照 SDK 1.4.0 后这个前提不成立：同进程可以挂
 * 多条 AgentSession。共享的只是 codemode worker 池容量（默认 2，满了排队）。
 *
 * ADR-0018：一个宿主进程挂多条 PiRuntime。会话是 Map 里的对象，不是进程。
 * 切走只停这条的事件转发，不杀进程，也不 dispose 别人。
 * 崩溃域因此是整份宿主：进程挂了，里面的活跃会话一起断，主进程按 id 各自重开。
 *
 * ## 协议
 *
 * 纯 JSON 消息（MessagePort postMessage）。id 是会话键，不是进程键：
 *   main → host  { t: "init",   id, opts }               在本进程新建一条 PiRuntime
 *                { t: "call",   id, seq, method, args }  调该条的公共方法（含 async）
 *                { t: "eventSinkOff", id }               停放这一条：事件不再转发
 *                { t: "eventSinkOn", id }                接回这一条
 *                { t: "drop", id, seq }                  拆掉这一条，进程留下
 *                { t: "dispose" }                        拆光并退出进程（关应用）
 *   host → main  { t: "ready", id, info }                该条 init 完成
 *                { t: "result", id, seq, ok, value }     call / drop 的返回
 *                { t: "event", id, event }               该条的 RuntimeEvent
 *                { t: "fatal", id?, message }            不可恢复错误
 *                { t: "seatbelt", id, seq, command, cwd, cfg }
 *                { t: "browser", id, seq, tool, ctx, args }
 *   main → host  { t: "seatbelt-result", id, seq, ok, value }
 *                { t: "browser-result", id, seq, ok, value }
 *
 * ## 回调类 opts 的处理
 *
 * RuntimeOptions 里的 onExpertGrew 是函数，不能过 postMessage。宿主侧
 * 用本地实现替代（专家成长写回 settings 走 call("persistExpertGrew")），
 * 见 optsWithCallbacks()。
 */

import { pathToFileURL } from "node:url";
import { bindHostBrowser, bindHostSeatbelt } from "./host-seatbelt.js";
import { bindHostConflictQuery, type ConflictAnswer } from "./host-conflict.js";
import { disposeAllSessions } from "./host-retire.js";
import * as path from "node:path";
import * as fs from "node:fs";

/**
 * 宿主进程拿不到 Electron app —— 全部路径由主进程经环境变量传入。
 * pi-runtime.ts 的 app.* 调用在 catch 分支回落 process.cwd() /
 * process.env.CEREBRO_USER_DATA，这里把可提前算好的都注入。
 */
function bootstrapPaths(mainEntryDir: string): void {
  const distElectronDir = path.dirname(mainEntryDir);
  const appRoot = path.join(distElectronDir, "..");
  process.env.CEREBRO_APP_ROOT = appRoot;
  if (!process.env.CEREBRO_USER_DATA) {
    process.env.CEREBRO_USER_DATA = path.join(appRoot, ".cerebro-host-userdata");
  }
}

interface HostMessage {
  t: string;
  tool?: string;
  ctx?: { threadId: string; agentId: string | null };
  id?: string | null;
  seq?: number;
  method?: string;
  args?: unknown[] | unknown;
  opts?: Record<string, unknown>;
  event?: unknown;
  info?: Record<string, unknown>;
  ok?: boolean;
  value?: unknown;
  message?: string;
  command?: string;
  cwd?: string;
  cfg?: unknown;
}

interface LiveSession {
  runtime: import("./pi-runtime.js").PiRuntime;
  /** init 完成前、或停放期间，事件先攒在这条自己的缓冲里。 */
  pendingEvents: unknown[];
  /** 主进程正在看这条时才转发。停放后只缓冲，不 postMessage。 */
  sinkAttached: boolean;
}

/** 一个进程里的全部会话。键是主进程传来的 conversationKey。 */
const sessions = new Map<string, LiveSession>();

function post(msg: HostMessage): void {
  try {
    process.parentPort.postMessage(msg);
  } catch {
    /* 端口已关：宿主将随进程退出被回收 */
  }
}

/**
 * 治理事件类型：停放（sinkAttached=false）也必须实时送达主进程。
 *
 * 收件箱（approval-*）与任务面板（bg-tasks-changed）的观察口都在主进程，
 * 若这类事件被缓冲，"人在 B 会话、A 弹审批卡"就退回成"切回去才能看到"
 * ——多会话治理 P1/P2 的核心场景直接失效。渲染层的卡面重建不依赖事件
 * 重放（replayPendingApprovals 兜底），所以绕过缓冲不会漏 UI 状态。
 */
const GOVERNANCE_EVENT_TYPES = new Set(["approval-request", "approval-resolved", "bg-tasks-changed", "trace-updated"]);

function emitFor(id: string, e: unknown): void {
  const live = sessions.get(id);
  if (!live) return;
  const type = (e as { type?: string } | null)?.type;
  if (type != null && GOVERNANCE_EVENT_TYPES.has(type)) {
    /* 治理事件不缓冲：观察口在主进程，必须实时到达 */
    post({ t: "event", id, event: e });
    return;
  }
  if (live.sinkAttached) {
    post({ t: "event", id, event: e });
  } else {
    live.pendingEvents.push(e);
  }
}

function flushPending(id: string): void {
  const live = sessions.get(id);
  if (!live) return;
  const buffered = live.pendingEvents;
  live.pendingEvents = [];
  for (const ev of buffered) post({ t: "event", id, event: ev });
}

/** 判断一个 opts 字段是不是函数（函数过不了 postMessage）。 */
function isCallbackKey(key: string): boolean {
  return key === "onExpertGrew";
}

/** 宿主侧重建回调：专家成长的结果回传主进程持久化。 */
function optsWithCallbacks(opts: Record<string, unknown>): Record<string, unknown> {
  const next = { ...opts };
  if ("onExpertGrew" in next) {
    next.onExpertGrew = (expertId: string, skillName: string) => {
      /* 同步接口 → 主进程侧用 result seq 回包太绕；走内存承诺，
         真实持久化由主进程在 result 分支处理。成长回调极少触发，
         先本地给出乐观值，主进程以 expert-grew 事件为准。 */
      return null;
    };
  }
  return next;
}

/**
 * 建 PiRuntime 并等它 start() 完成。两条发起路径共用：
 *   · `{ t: "init" }`           —— 宿主侧原生协议（直接 postMessage 的一方）
 *   · `{ t: "call", "init" }`   —— 主进程 proxy.call("init") 走的就是这条
 * 后者早先被 `if (!runtime)` 挡成「宿主未初始化」，createRuntime 永远拿不到
 * runtime，是「Pi Runtime 未启动」的直接原因。
 */
async function initRuntime(
  rawOpts: Record<string, unknown> | undefined,
  id?: string | null,
): Promise<{
  workspace: string;
  modelName: string | undefined;
  conversationKey: string;
  conversationId: string;
}> {
  /**
   * id 是这条会话的键，也是后续 call 的路由键。漏掉赋值会让 init
   * 成功、后续调用全部「宿主未初始化」——排查起来极像握手丢了。
   */
  const sessionId = id != null && id !== "" ? String(id) : "";
  if (!sessionId) throw new Error("init 缺少会话 id");
  const previous = sessions.get(sessionId);
  if (previous) {
    try {
      await previous.runtime.dispose();
    } catch {
      /* 同键重建：旧的拆不掉也不能挡住新的 */
    }
    sessions.delete(sessionId);
  }
  const { PiRuntime } = await import("./pi-runtime.js");
  const cleanOpts = optsWithCallbacks(rawOpts ?? {});
  const live: LiveSession = {
    runtime: undefined as unknown as import("./pi-runtime.js").PiRuntime,
    pendingEvents: [],
    sinkAttached: false,
  };
  live.runtime = new PiRuntime(cleanOpts as never, (ev) => emitFor(sessionId, ev));
  // 强制隔离判定走 conflict-query 回程（会话 id 在闭包里捕获——
  // 查询发生在后续工具调用里，activeCallSessionId 届时可能已变）。
  live.runtime.setConflictResolver(async (cwd): Promise<ConflictAnswer | null> => {
    const v = (await requestConflictQuery(sessionId, cwd)) as ConflictAnswer | null;
    return v ?? null;
  });
  sessions.set(sessionId, live);
  try {
    await live.runtime.start();
  } catch (err) {
    sessions.delete(sessionId);
    throw err;
  }
  const info = {
    workspace: live.runtime.workspace,
    modelName: live.runtime.modelName,
    conversationKey: live.runtime.conversationKey(),
    conversationId: live.runtime.currentConversationId(),
  };
  /* start() 期间的 ready 等事件此刻才允许流出 */
  live.sinkAttached = true;
  flushPending(sessionId);
  return info;
}

/** 正在执行 call 的会话。异常从这条调用里抛出时，只拆它。 */
let activeCallSessionId = "";
let seatbeltSeq = 0;
const seatbeltPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let browserSeq = 0;
const browserPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let conflictSeq = 0;
const conflictPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

/**
 * 写冲突查询回程（强制隔离判定用）：「别的会话共享了哪个仓库」只有
 * 主进程知道。与 seatbelt 同构，但**超时必须短**——写闸是热路径上的
 * 同步前置，回程黑洞挂 12h 等于把每次写都拖死；2s 内不答按无冲突
 * 继续（fail-open，黄条提示仍在主进程侧兜底）。
 */
async function requestConflictQuery(sessionId: string, cwd: string): Promise<unknown> {
  const seq = ++conflictSeq;
  return new Promise((resolve, reject) => {
    conflictPending.set(seq, { resolve, reject });
    const timer = setTimeout(() => {
      conflictPending.delete(seq);
      reject(new Error("主进程 conflict-query 回包超时"));
    }, 2000);
    const pending = conflictPending.get(seq);
    if (pending) {
      const orig = pending.resolve;
      pending.resolve = (v) => {
        clearTimeout(timer);
        orig(v);
      };
      const origReject = pending.reject;
      pending.reject = (e) => {
        clearTimeout(timer);
        origReject(e);
      };
    }
    post({ t: "conflict-query", id: sessionId, seq, cwd });
  });
}

/** 宿主进程在 Chromium 沙箱里，seatbelt 只能回主进程套。 */
async function requestSeatbelt(
  command: string,
  cwd: string,
  cfg: unknown,
): Promise<unknown> {
  const seq = ++seatbeltSeq;
  return new Promise((resolve, reject) => {
    seatbeltPending.set(seq, { resolve, reject });
    const timer = setTimeout(() => {
      seatbeltPending.delete(seq);
      reject(new Error("主进程 seatbelt 回包超时"));
    }, 12 * 60 * 60 * 1000);
    const pending = seatbeltPending.get(seq);
    if (pending) {
      const orig = pending.resolve;
      pending.resolve = (v) => {
        clearTimeout(timer);
        orig(v);
      };
      const origReject = pending.reject;
      pending.reject = (e) => {
        clearTimeout(timer);
        origReject(e);
      };
    }
    post({ t: "seatbelt", id: activeCallSessionId, seq, command, cwd, cfg });
  });
}

/** 内置浏览器视图在主窗口。工具调用交回主进程，等结果再给模型。 */
function requestBrowser(
  tool: string,
  ctx: { threadId: string; agentId: string | null },
  args: unknown,
): Promise<unknown> {
  const seq = ++browserSeq;
  return new Promise((resolve, reject) => {
    browserPending.set(seq, { resolve, reject });
    const timer = setTimeout(() => {
      browserPending.delete(seq);
      reject(new Error("主进程内置浏览器回包超时"));
    }, 60_000);
    const pending = browserPending.get(seq);
    if (pending) {
      const orig = pending.resolve;
      pending.resolve = (v) => {
        clearTimeout(timer);
        orig(v);
      };
      const origReject = pending.reject;
      pending.reject = (e) => {
        clearTimeout(timer);
        origReject(e);
      };
    }
    post({ t: "browser", id: activeCallSessionId, seq, tool, ctx, args });
  });
}

async function handleCall(seq: number, method: string, args: unknown[], msgId?: string | null): Promise<void> {
  const sessionId = msgId != null && msgId !== "" ? String(msgId) : "";
  /**
   * init 必须在这里接住。
   *
   * 主进程用 `await proxy.call("init", opts)` 建会话 —— 代理发的是
   * { t: "call", method: "init" }，而 switch 里的 `case "init"` 只认
   * { t: "init" }，从主进程这条路径根本走不到。落到这里时这条会话
   * 还不在 Map 里，旧的 `if (!runtime)` 会直接回「宿主未初始化」。
   *
   * 这里把 init 当成一次普通调用执行，并用 result 回包（ready 仍照发，
   * 代理靠它填 workspace / conversationKey 等同步读属性）。
   * 同进程已有别的会话时，这条 init 不得 dispose 它们。
   */
  if (method === "init") {
    try {
      const info = await initRuntime(args[0] as Record<string, unknown> | undefined, sessionId);
      /**
       * ready 必须照发：代理的 workspace/hasSession/conversationKey 等
       * 同步读属性全靠 ready 消息填 info。call-init 只回 result 不发
       * ready 的话，init 明明成功、代理仍当宿主未就绪（hasSession=false），
       * 界面上就是「应用预设失败：会话尚未就绪」。
       */
      post({ t: "ready", id: sessionId, info });
      post({ t: "result", id: sessionId, seq, ok: true, value: info });
    } catch (e) {
      post({ t: "result", id: sessionId, seq, ok: false, value: (e as Error)?.message ?? String(e) });
    }
    return;
  }
  const live = sessions.get(sessionId);
  if (!live) {
    post({ t: "result", id: sessionId, seq, ok: false, value: "宿主未初始化" });
    return;
  }
  const runtime = live.runtime;
  const rt = runtime as unknown as Record<string, unknown>;
  const fn = rt[method];
  if (typeof fn !== "function") {
    /**
     * getter 兜底：PiRuntime 上有一批同步 getter（currentTrust 等），
     * 主进程统一按 call(method) 调。方法表里没有就试着当属性读一次，
     * 命中 getter 就回它的值 —— 语义与主进程内直读一致。
     */
    const getterValue = (rt as unknown as { [k: string]: unknown })[method];
    if (getterValue !== undefined && typeof getterValue !== "function") {
      post({ t: "result", id: sessionId, seq, ok: true, value: getterValue });
      return;
    }
    post({ t: "result", id: sessionId, seq, ok: false, value: `宿主没有方法 ${method}` });
    return;
  }
  const previousCall = activeCallSessionId;
  activeCallSessionId = sessionId;
  try {
    const value = await (fn as (...a: unknown[]) => unknown).apply(runtime, args);
    post({ t: "result", id: sessionId, seq, ok: true, value: value === undefined ? null : value });
  } catch (e) {
    post({ t: "result", id: sessionId, seq, ok: false, value: (e as Error)?.message ?? String(e) });
  } finally {
    activeCallSessionId = previousCall;
  }
}

async function main(): Promise<void> {
  const entryArg = process.argv.find((a) => a.startsWith("--entry-dir="));
  if (!entryArg) {
    post({ t: "fatal", message: "缺少 --entry-dir 参数" });
    return;
  }
  bootstrapPaths(entryArg.split("=")[1]);

  process.parentPort.on("message", async (e: Electron.MessageEvent) => {
    const msg = e.data as HostMessage;
    switch (msg.t) {
      case "init": {
        const sessionId = String(msg.id ?? "");
        try {
          const info = await initRuntime(msg.opts, sessionId);
          post({ t: "ready", id: sessionId, info });
        } catch (err) {
          post({ t: "fatal", id: sessionId, message: (err as Error)?.message ?? String(err) });
        }
        return;
      }
      case "seatbelt-result": {
        const pending = seatbeltPending.get(Number(msg.seq));
        if (!pending) return;
        seatbeltPending.delete(Number(msg.seq));
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(String(msg.value ?? "seatbelt 失败")));
        return;
      }
      case "conflict-query-result": {
        const pending = conflictPending.get(Number(msg.seq));
        if (!pending) return;
        conflictPending.delete(Number(msg.seq));
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(String(msg.value ?? "conflict-query 失败")));
        return;
      }
      case "browser-result": {
        const pending = browserPending.get(Number(msg.seq));
        if (!pending) return;
        browserPending.delete(Number(msg.seq));
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(String(msg.value ?? "内置浏览器操作失败")));
        return;
      }
      case "call": {
        await handleCall(Number(msg.seq), String(msg.method), Array.isArray(msg.args) ? msg.args : [], msg.id);
        return;
      }
      case "eventSinkOff": {
        const live = msg.id ? sessions.get(String(msg.id)) : undefined;
        if (live) live.sinkAttached = false;
        return;
      }
      case "eventSinkOn": {
        const sessionId = String(msg.id ?? "");
        const live = sessions.get(sessionId);
        if (!live) return;
        live.sinkAttached = true;
        flushPending(sessionId);
        return;
      }
      case "drop": {
        /**
         * 只拆这一条。进程留下：别的会话还在这个宿主里跑。
         * 没有 id 时绝不遍历拆光——那会把同进程的其它任务掐掉。
         */
        const sessionId = String(msg.id ?? "");
        const live = sessions.get(sessionId);
        if (live) {
          sessions.delete(sessionId);
          try {
            await live.runtime.dispose();
          } catch {
            /* 拆失败也要从 Map 里消失，避免僵尸会话继续吃调用 */
          }
        }
        if (msg.seq != null) {
          post({ t: "result", id: sessionId, seq: Number(msg.seq), ok: true, value: null });
        }
        return;
      }
      case "crash": {
        /* 测试口：模拟整份宿主崩溃。恢复链必须按崩溃前的清单重开。 */
        process.exit(86);
        return;
      }
      case "dispose": {
        /**
         * 关应用：并行退役全部 ModelRuntime（disposeAllSessions，见
         * host-retire.ts——并行、逐条自守、占位自守）。每条 dispose 内部
         * 有界 5s，并行保证整份宿主最多 5s 就能回包自退。
         */
        await disposeAllSessions(sessions);
        sessions.clear();
        post({ t: "result", id: msg.id, seq: Number(msg.seq), ok: true, value: null });
        process.exit(0);
        return;
      }
      default:
        return;
    }
  });

  bindHostSeatbelt(requestSeatbelt);
  bindHostConflictQuery(async (cwd): Promise<ConflictAnswer | null> => {
    const v = (await requestConflictQuery(activeCallSessionId, cwd)) as ConflictAnswer | null;
    return v ?? null;
  });
  bindHostBrowser(requestBrowser);
  post({ t: "host-up" });
}

/**
 * 一条会话自己抛出的异常只拆这一条。
 * 以前这里直接 process.exit，别的会话会跟着整个宿主一起断。
 * 分不出归属时才退出：那是进程级故障，不是某一条的错。
 */
async function isolateSessionFault(err: unknown): Promise<boolean> {
  const id = activeCallSessionId;
  const live = id ? sessions.get(id) : undefined;
  if (!live) return false;
  sessions.delete(id);
  post({
    t: "fatal",
    id,
    message: `这条会话异常，已从宿主拆出，其它会话继续：${err instanceof Error ? err.message : String(err)}`,
  });
  try {
    await live.runtime.dispose();
  } catch {
    /* 拆失败也已经从 Map 消失 */
  }
  return true;
}

process.on("uncaughtException", (err) => {
  void isolateSessionFault(err).then((isolated) => {
    if (isolated) return;
    post({ t: "fatal", message: err?.message ?? String(err) });
    process.exit(1);
  });
});
process.on("unhandledRejection", (reason) => {
  void isolateSessionFault(reason).then((isolated) => {
    if (isolated) return;
    post({ t: "fatal", message: reason instanceof Error ? reason.message : String(reason) });
  });
});

/**
 * SIGTERM = 主进程 rt.kill()（换网关 / 换会话级模型 / 换账户）。
 *
 * pi ≥1.11 retire 语义（#11692）：退出前必须退役全部 ModelRuntime ——
 * 停目录刷新与 auth 解析、等在途凭据写完，否则轮换中的 OAuth refresh
 * token 会丢。等待有上限（3s）：主进程期望 kill 是快的，被挂住的
 * 凭据写不能拖死整个重建链路。
 */
process.on("SIGTERM", () => {
  /**
   * SIGTERM = 主进程 rt.kill()（换网关 / 换会话级模型 / 换账户）。
   *
   * pi ≥1.11 retire 语义（#11692）：退出前必须退役全部 ModelRuntime ——
   * 停目录刷新与 auth 解析、等在途凭据写完，否则轮换中的 OAuth refresh
   * token 会丢。退役走 disposeAllSessions（并行、逐条自守，见
   * host-retire.ts）；等待有上限（3s）：主进程期望 kill 是快的，被
   * 挂住的凭据写不能拖死整个重建链路。
   */
  void Promise.race([
    disposeAllSessions(sessions),
    new Promise<void>((r) => setTimeout(r, 3000)),
  ]).finally(() => {
    process.exit(0);
  });
});

main().catch((err) => {
  post({ t: "fatal", message: err?.message ?? String(err) });
  process.exit(1);
});

/* entry-dir 由 argv 传入；fs/path 仅在上面 bootstrapPaths 用到，保留引用防 tree-shake */
void fs;
void pathToFileURL;
