/**
 * session-spawn.ts —— 宿主进程工厂（主进程侧）。
 *
 * 用 Electron utilityProcess.fork 拉起 session-host.js，拿 MessagePort
 * 造 RuntimeLike 代理。fork 的是编译产物 dist-electron/session-host.js
 * （与 main.js 同目录，bootstrap.cjs 已验证该产线）。
 *
 * ADR-0018：默认整份应用一个宿主。serviceName 固定，活动监视器里
 * 能认出这是会话宿主，而不是按侧栏条目去数 Node。
 */

import { app, utilityProcess, type UtilityProcess, type MessagePortMain } from "electron";
import * as os from "node:os";
import { codemodeWorkerSlotsFromEnv } from "./core/codemode-slots.js";
import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnRuntimeProxy, type RuntimeLike } from "./runtime-proxy.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** dist-electron/session-host.js（开发与打包都在 main.js 旁边）。 */
function hostEntryPath(): string {
  const candidate = path.join(__dirname, "session-host.js");
  if (fs.existsSync(candidate)) return candidate;
  /**
   * 打包后 __dirname 在 asar 里；utilityProcess 不能直接 fork asar 内
   * 文件时（Electron 对 utilityProcess 的 asar 支持随版本有差异），
   * 回落到 app.getAppPath() 拼一份。Electron ≥ 33 的 fork 已支持 asar
   * 路径解包，这里只是双保险。
   */
  return path.join(app.getAppPath(), "dist-electron", "session-host.js");
}

export interface SpawnOptions {
  /** 会话 id。共享宿主时只用于给这条代理贴标签，不决定进程名。 */
  conversationId: string;
  /** 宿主退出回调（崩溃 / kill 都会触发一次）。 */
  onClose: (code: number) => void;
  /**
   * 这条代理挂在已有宿主上。进程退出时每条代理都会收到回调；
   * kill() 只 drop 这一条，不杀整个进程。
   */
  shared?: { proc: UtilityProcess };
}

export function spawnSessionHost(opts: SpawnOptions): RuntimeLike {
  const shared = opts.shared;
  if (shared) {
    const proxy = spawnRuntimeProxy(shared.proc, opts.conversationId, opts.onClose, { sharedExit: true });
    (proxy as unknown as { __proc?: UtilityProcess }).__proc = shared.proc;
    return proxy;
  }
  const entry = hostEntryPath();
  const proc: UtilityProcess = utilityProcess.fork(
    entry,
    [`--entry-dir=${app.getAppPath()}`],
    {
      serviceName: "cortex-session-host",
      /**
       * stdio：宿主的 console 输出继承主进程日志通道，排查不丢线索。
       * ignored = 不额外接管 fd。
       */
      stdio: "inherit",
      /**
       * codemode 槽位是进程级的。SDK 默认 2，满了等 60 秒再失败。
       * 并行会话不该被这个默认值卡住；宿主按机器核数放开，至少 8。
       */
      env: {
        ...process.env,
        /* 槽位计算单一真相见 core/codemode-slots.ts（门禁与系统提示共用）。 */
        PI_CODEMODE_MAX_WORKERS: codemodeWorkerSlotsFromEnv(os.cpus()?.length).toString(),
        CEREBRO_SESSION_HOST: "1",
      },
      /**
       * 宿主要跑 Pi SDK（quickjs wasm、子进程 bash），不能进 Chromium
       * 沙箱。utilityProcess 默认就比 renderer 宽松，这里显式声明意图。
       */
      execArgv: [],
    },
  );

  const proxy = spawnRuntimeProxy(proc, opts.conversationId, (code) => {
    try {
      proc.kill();
    } catch {
      /* 已退出 */
    }
    opts.onClose(code);
  });
  (proxy as unknown as { __proc?: UtilityProcess }).__proc = proc;
  return proxy;
}

/** 让 proxy.kill() → proc.kill() 真正生效：把 UtilityProcess 接进代理。 */
export function proxyPortOf(proxy: RuntimeLike): MessagePortMain | null {
  return (proxy as unknown as { __port?: MessagePortMain }).__port ?? null;
}
