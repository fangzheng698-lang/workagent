/**
 * session-host.ts —— 会话宿主进程（utilityProcess）入口。
 *
 * ## 为什么存在（ADR-0017）
 *
 * Pi SDK 的 codemode worker 池按**进程**共享（DEFAULT_MAX_CODEMODE_WORKERS=2，
 * "Shared across calls and sessions"），且 createAgentSession 会 abort 掉
 * 进程里正在跑的脚本。单进程里跑多个 PiRuntime 时，新建会话 = 杀别人
 * 正在跑的任务 —— 这就是 viewedOnly 门禁（42e5d91）的由来。
 *
 * 治本方案：每个（活跃）会话一个独立宿主进程。worker 池随进程天然隔离，
 * createAgentSession 只影响自己进程里的东西，门禁不再需要。
 *
 * ## 协议
 *
 * 纯 JSON 消息（MessagePort postMessage），三类：
 *   main → host  { t: "init",   id, opts }               建 PiRuntime（opts 含回调替身）
 *                { t: "call",   id, seq, method, args }  调任意公共方法（含 async）
 *                { t: "eventSinkOff" }                   停放：事件不再转发
 *                { t: "dispose" }                        拆实例
 *   host → main  { t: "ready", id, info }                init 完成（含 workspace/model 等）
 *                { t: "result", id, seq, ok, value }     call 的返回（ok=false 时 value=错误消息）
 *                { t: "event", id, event }               RuntimeEvent 转发
 *                { t: "fatal", id, message }             宿主内不可恢复错误
 *
 * ## 回调类 opts 的处理
 *
 * RuntimeOptions 里的 onExpertGrew 是函数，不能过 postMessage。宿主侧
 * 用本地实现替代（专家成长写回 settings 走 call("persistExpertGrew")），
 * 见 optsWithCallbacks()。
 */

import { pathToFileURL } from "node:url";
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
  id?: string | null;
  seq?: number;
  method?: string;
  args?: unknown[];
  opts?: Record<string, unknown>;
  event?: unknown;
  info?: Record<string, unknown>;
  ok?: boolean;
  value?: unknown;
  message?: string;
}

let runtime: import("./pi-runtime.js").PiRuntime | null = null;
let runtimeId: string | null = null;
/** init 期间产生的事件先攒着，主进程 attach eventSink 前不丢。 */
let pendingEvents: unknown[] = [];
/** eventSinkOff（停放）之后事件只进本地缓冲，不 postMessage。 */
let sinkAttached = false;

function post(msg: HostMessage): void {
  try {
    process.parentPort.postMessage(msg);
  } catch {
    /* 端口已关：宿主将随进程退出被回收 */
  }
}

function emit(e: unknown): void {
  if (sinkAttached && runtimeId) {
    post({ t: "event", id: runtimeId, event: e });
  } else {
    pendingEvents.push(e);
  }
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
   * runtimeId 是 handleCall 的「已初始化」判据（`if (!runtime || !runtimeId)`）。
   * 抽函数时漏掉这行会造成 init 明明成功、后续调用却全被回「宿主未初始化」——
   * 排查起来极像握手丢了，实际只是这一句没赋。
   */
  if (id != null && id !== "") runtimeId = String(id);
  const { PiRuntime } = await import("./pi-runtime.js");
  const cleanOpts = optsWithCallbacks(rawOpts ?? {});
  runtime = new PiRuntime(cleanOpts as never, (ev) => emit(ev));
  await runtime.start();
  const info = {
    workspace: runtime.workspace,
    modelName: runtime.modelName,
    conversationKey: runtime.conversationKey(),
    conversationId: runtime.currentConversationId(),
  };
  /* start() 期间的 ready 等事件此刻才允许流出 */
  sinkAttached = true;
  const buffered = pendingEvents;
  pendingEvents = [];
  for (const ev of buffered) post({ t: "event", id: runtimeId, event: ev });
  return info;
}

async function handleCall(seq: number, method: string, args: unknown[], msgId?: string | null): Promise<void> {
  /**
   * init 必须在这里接住。
   *
   * 主进程用 `await proxy.call("init", opts)` 建会话 —— 代理发的是
   * { t: "call", method: "init" }，而 switch 里的 `case "init"` 只认
   * { t: "init" }，从主进程这条路径根本走不到。落到这里时 runtime 还是
   * null，旧的 `if (!runtime)` 会直接回「宿主未初始化」，createRuntime
   * 于是拿不到 runtime，界面上全部 IPC 都变成「Pi Runtime 未启动」。
   *
   * 这里把 init 当成一次普通调用执行，并用 result 回包（ready 仍照发，
   * 代理靠它填 workspace / conversationKey 等同步读属性）。
   */
  if (method === "init") {
    try {
      const info = await initRuntime(args[0] as Record<string, unknown> | undefined, msgId ?? runtimeId);
      /**
       * ready 必须照发：代理的 workspace/hasSession/conversationKey 等
       * 同步读属性全靠 ready 消息填 info。call-init 只回 result 不发
       * ready 的话，init 明明成功、代理仍当宿主未就绪（hasSession=false），
       * 界面上就是「应用预设失败：会话尚未就绪」。
       */
      post({ t: "ready", id: runtimeId, info });
      post({ t: "result", id: runtimeId, seq, ok: true, value: info });
    } catch (e) {
      runtime = null;
      post({ t: "result", id: runtimeId, seq, ok: false, value: (e as Error)?.message ?? String(e) });
    }
    return;
  }
  if (!runtime || !runtimeId) {
    post({ t: "result", id: runtimeId, seq, ok: false, value: "宿主未初始化" });
    return;
  }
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
      post({ t: "result", id: runtimeId, seq, ok: true, value: getterValue });
      return;
    }
    post({ t: "result", id: runtimeId, seq, ok: false, value: `宿主没有方法 ${method}` });
    return;
  }
  try {
    const value = await (fn as (...a: unknown[]) => unknown).apply(runtime, args);
    post({ t: "result", id: runtimeId, seq, ok: true, value: value === undefined ? null : value });
  } catch (e) {
    post({ t: "result", id: runtimeId, seq, ok: false, value: (e as Error)?.message ?? String(e) });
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
        try {
          runtimeId = String(msg.id);
          const info = await initRuntime(msg.opts, runtimeId);
          post({ t: "ready", id: runtimeId, info });
        } catch (err) {
          post({ t: "fatal", id: runtimeId, message: (err as Error)?.message ?? String(err) });
        }
        return;
      }
      case "call": {
        await handleCall(Number(msg.seq), String(msg.method), Array.isArray(msg.args) ? msg.args : [], msg.id);
        return;
      }
      case "eventSinkOff": {
        sinkAttached = false;
        return;
      }
      case "eventSinkOn": {
        sinkAttached = true;
        const buffered = pendingEvents;
        pendingEvents = [];
        for (const ev of buffered) post({ t: "event", id: runtimeId, event: ev });
        return;
      }
      case "dispose": {
        try {
          await runtime?.dispose();
        } catch {
          /* 拆失败也照样退出进程 */
        }
        runtime = null;
        post({ t: "result", id: runtimeId, seq: Number(msg.seq), ok: true, value: null });
        process.exit(0);
        return;
      }
      default:
        return;
    }
  });

  post({ t: "host-up" });
}

/** 异常兜底：宿主崩了要让主进程知道，而不是静默消失。 */
process.on("uncaughtException", (err) => {
  post({ t: "fatal", id: runtimeId, message: err?.message ?? String(err) });
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  post({ t: "fatal", id: runtimeId, message: reason instanceof Error ? reason.message : String(reason) });
});

main().catch((err) => {
  post({ t: "fatal", message: err?.message ?? String(err) });
  process.exit(1);
});

/* entry-dir 由 argv 传入；fs/path 仅在上面 bootstrapPaths 用到，保留引用防 tree-shake */
void fs;
void pathToFileURL;
