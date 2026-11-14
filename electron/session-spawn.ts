/**
 * session-spawn.ts —— 宿主进程工厂（主进程侧）。
 *
 * 用 Electron utilityProcess.fork 拉起 session-host.js，拿 MessagePort
 * 造 RuntimeLike 代理。fork 的是编译产物 dist-electron/session-host.js
 * （与 main.js 同目录，bootstrap.cjs 已验证该产线）。
 *
 * serviceName 让活动监视器/ps 里能认出这是哪条会话，排查时不用猜 pid。
 */

import { app, utilityProcess, type UtilityProcess, type MessagePortMain } from "electron";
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
  /** 会话 id（parkKey 同源），仅用于命名进程与日志。 */
  conversationId: string;
  /** 宿主退出回调（崩溃 / kill 都会触发一次）。 */
  onClose: (code: number) => void;
}

export function spawnSessionHost(opts: SpawnOptions): RuntimeLike {
  const entry = hostEntryPath();
  const proc: UtilityProcess = utilityProcess.fork(
    entry,
    [`--entry-dir=${app.getAppPath()}`],
    {
      serviceName: `cortex-session-${opts.conversationId}`.slice(0, 60),
      /**
       * stdio：宿主的 console 输出继承主进程日志通道，排查不丢线索。
       * ignored = 不额外接管 fd。
       */
      stdio: "inherit",
      /**
       * 宿主要跑 Pi SDK（quickjs wasm、子进程 bash），不能进 Chromium
       * 沙箱。utilityProcess 默认就比 renderer 宽松，这里显式声明意图。
       */
      execArgv: [],
    },
  );

  return spawnRuntimeProxy(proc, opts.conversationId, (code) => {
    try {
      proc.kill();
    } catch {
      /* 已退出 */
    }
    opts.onClose(code);
  });
}

/** 让 proxy.kill() → proc.kill() 真正生效：把 UtilityProcess 接进代理。 */
export function proxyPortOf(proxy: RuntimeLike): MessagePortMain | null {
  return (proxy as unknown as { __port?: MessagePortMain }).__port ?? null;
}
