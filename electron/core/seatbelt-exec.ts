/**
 * seatbelt 执行层 —— 在 macOS 原生沙盒里跑命令（对齐 WorkBuddy 的做法）。
 *
 * ## 为什么不能 spawn `/usr/bin/sandbox-exec`
 *
 * 实测（2026-10-26）：`/usr/bin/sandbox-exec` 自己就跑在系统沙箱里，
 * 从受限父进程调它会 `sandbox_apply: Operation not permitted`（退出码 71）。
 * WorkBuddy 的 `sandbox-center` 也不 spawn 它 —— `otool -L` 只看到
 * `libc++ / libiconv / libSystem`，是直接调 `sandbox_init` 私有 API。
 *
 * 我们的 `native/seatbelt/cortex-seatbelt.c` 走同一条路。
 *
 * ## 关键：父进程决定成败
 *
 * seatbelt 只能**收紧**、不能**放宽**。所以能不能 apply 取决于
 * 「调用进程当下是否已在沙箱里」，而不是代码写得对不对：
 *
 *   · 从 Electron 主进程 spawn → 稳定可用（实测 20/20）
 *   · 从某个已受限的 shell spawn → 一律 126
 *
 * 这就是为什么执行入口必须在**主进程**，不能是 renderer 或 utilityProcess
 * （后者在 Chromium 沙箱内）。
 *
 * ## 与 Docker 通道的分工
 *
 *   seatbelt：语义准（per-op 文件、进程 exec、网络兜底），轻量（44ms），
 *             但共享宿主进程空间 —— 隔离强度低于容器
 *   docker  ：隔离强（独立 namespace/cgroup/rootfs），但 mount 语义粗
 * 用户按场景选，两者不互相替代。
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildProfileFromConfig } from "./seatbelt-profile.js";
import type { SandboxConfig } from "./sandbox-policy.js";
import type { SandboxRunResult } from "./sandbox-exec.js";
import { classifyDenial, applyDenialRewrite, type DenialPolicyView } from "./denial.js";

/** 二进制路径。打包后位于 resources 下，开发时在 out/seatbelt/。 */
export function resolveSeatbeltBin(): string {
  /**
   * `process.resourcesPath` 是 Electron 注入的，不在 Node 类型里 ——
   * 直接访问会 TS2339。这里显式收窄，避免用 `any` 把类型检查绕过去。
   */
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath ?? "";
  const candidates = [
    // 打包后：asar 外（可执行文件不能放 asar 内）
    path.join(resourcesPath, "seatbelt", "cortex-seatbelt"),
    // 开发态：cwd 与模块相对位置各试一次
    path.join(process.cwd(), "out", "seatbelt", "cortex-seatbelt"),
    /**
     * 不用 `__dirname`：本项目是 ESM（package.json type=module），
     * `__dirname` 未定义会直接抛 ReferenceError，把整条执行链打断 ——
     * 表现为所有命令返回 "未执行"，但错误信息与沙箱毫无关系，极难定位
     * （实测踩过）。用 import.meta.url 派生目录。
     */
    path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "out", "seatbelt", "cortex-seatbelt"),
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { /* 路径不可读就跳过 */ }
  }
  return candidates[1];
}

export interface SeatbeltProbe {
  ok: boolean;
  bin: string;
  /** 失败原因（ok=false 时给出）。 */
  error?: string;
}

/**
 * 探测 seatbelt 是否可用。
 *
 * 必须**实际执行** `--check`，不能靠"文件存在"判断 —— 二进制存在但
 * 环境受限时 apply 仍会失败（126）。把这个区分做实，fail-closed 才有意义。
 */
export function probeSeatbelt(): SeatbeltProbe {
  if (process.platform !== "darwin") {
    return { ok: false, bin: "", error: "seatbelt 仅 macOS 可用" };
  }
  const bin = resolveSeatbeltBin();
  if (!fs.existsSync(bin)) {
    return {
      ok: false, bin,
      error: `二进制不存在：${bin}（先跑 bash scripts/build-seatbelt.sh）`,
    };
  }
  try {
    const out = execFileSync(bin, ["--check"], {
      encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
    });
    if (out.includes("APPLY_OK")) return { ok: true, bin };
    return { ok: false, bin, error: `--check 输出异常：${out.trim().slice(0, 120)}` };
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    return {
      ok: false, bin,
      error: `apply 失败（退出码 ${err.status ?? "?"}）：${String(err.stderr ?? "").trim().slice(0, 160)}`,
    };
  }
}

const MAX_OUT = 60_000;

/**
 * 在 seatbelt 沙盒里执行一条命令。
 *
 * 流程：生成 profile → 写临时文件 → `cortex-seatbelt --profile-file P -- cmd`
 *
 * profile 写临时文件而不是走 stdin/argv，是因为 argv 长度有上限，
 * 而规则一多就会超（WorkBuddy 那份有 44 条）。
 *
 * @param forbidden 禁止执行的程序绝对路径（对齐 forbiddenPrograms）
 */
export async function runInSeatbelt(
  command: string,
  hostWorkspace: string,
  cfg: SandboxConfig,
  forbidden: string[] = [],
  /** 会话是否处于少问/自主档 —— 决定被拒后建议"直接提权"还是"申请附加权限"。 */
  autonomous = false,
  /**
   * 出网代理地址（`http://127.0.0.1:PORT`），有值才注入。
   *
   * ## 为什么必须注入而不是"放开 network*"
   *
   * seatbelt 的策略里没有"只允许这个域名"的表达 —— 要么断网
   * （`deny network*`），要么放开。所以"允许出网 + 域名裁决"这一档
   * 只能靠**代理**实现：策略放开 network* 时，同时把 http_proxy 指到
   * 本地代理，让域名裁决发生在代理而不是内核。
   *
   * 早先没传这个参数，于是 allowNetwork=true 时就等于**直连全网**，
   * egress 里配的规则一条不生效（正是"以为管了、其实没管"）。
   *
   * 诚实的边界：不认 http_proxy 的程序（裸 socket）仍会直连。
   * 这跟 docker 通道同一个已知缺口，不在这一层解决。
   */
  proxyUrl?: string,
  /**
   * 增量输出回调（可选）。只在沙盒**确认可用之后**才会被调用 ——
   * "先探再用"那段在此之前就 return 了，所以这里传进来的回调
   * 不会用来传递"沙盒没起来"的错误。
   */
  onOutput?: (chunk: string) => void,
  /**
   * 用户中止信号（可选）。abort → SIGKILL 子进程，结论写成 reason: "aborted"。
   *
   * 为什么不能只在调用方事后检查 `signal.aborted`：命令照旧跑满超时，
   * 用户点了停止但 `npm install` 还在改文件 —— "说停了但没停"。
   */
  signal?: AbortSignal,
): Promise<SandboxRunResult> {
  const started = Date.now();

  if (!hostWorkspace || !fs.existsSync(hostWorkspace)) {
    return {
      ok: false, output: `会话工作区不存在：${hostWorkspace || "(空)"}`,
      exitCode: null, sandboxed: false, reason: "no-workspace",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  /**
   * ★ 先探再用。
   *
   * 不做"先跑再判断"：若 apply 失败而命令仍被执行，用户就在
   * 「以为隔离了」的前提下产生了真实副作用。这是最坏的安全态。
   */
  const probe = probeSeatbelt();
  if (!probe.ok) {
    return {
      ok: false,
      output: `seatbelt 不可用，未执行命令：${probe.error ?? "未知原因"}`,
      exitCode: null, sandboxed: false, reason: "seatbelt-unavailable",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  const profile = buildProfileFromConfig(hostWorkspace, cfg, forbidden);

  // profile 放在工作区外的临时目录：避免命令自己改掉约束自己的规则
  const profDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-sbx-prof-"));
  const profPath = path.join(profDir, "policy.sb");
  fs.writeFileSync(profPath, profile, { mode: 0o600 });

  const cleanup = () => {
    try { fs.rmSync(profDir, { recursive: true, force: true }); } catch { /* 残留无害 */ }
  };

  const timeoutMs = Math.max(1, cfg.timeoutSec) * 1000;

  return new Promise<SandboxRunResult>((resolve) => {
    let settled = false;
    const done = (r: SandboxRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(r);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        probe.bin,
        ["--profile-file", profPath, "--", cfg.shell === "bash" ? "/bin/bash" : "/bin/sh", "-c", command],
        {
          cwd: hostWorkspace, stdio: ["ignore", "pipe", "pipe"],
          /**
           * ★ detached 为了**能杀干净**，不是为了脱离管控（不 unref，父进程照旧等 close）。
           *
           * sandbox-exec 下面还有 `/bin/sh -c command`，命令的子孙（npm → node）
           * 才是真正干活的。只 kill sandbox-exec 会留下孤儿继续跑 ——
           * 在 host 通道上实测过：中止发起后调用仍耗满 3 秒。
           * detached 让 child 成为进程组组长，可用 `process.kill(-pid)` 整组杀掉。
           */
          detached: true,
          /**
           * 注入代理变量：大小写两套都要（curl/git 读小写，部分 Go/Rust 读大写）。
           * `no_proxy` 放本地回环，否则访问 127.0.0.1 的服务会绕进代理。
           */
          env: proxyUrl
            ? {
              ...process.env,
              http_proxy: proxyUrl, HTTP_PROXY: proxyUrl,
              https_proxy: proxyUrl, HTTPS_PROXY: proxyUrl,
              no_proxy: "localhost,127.0.0.1",
              NO_PROXY: "localhost,127.0.0.1",
              CORTEX_EGRESS_PROXY_PORT: new URL(proxyUrl).port,
            }
            : process.env,
        },
      );
    } catch (e) {
      done({
        ok: false, output: `启动 seatbelt 失败：${(e as Error).message}`,
        exitCode: null, sandboxed: false, reason: "spawn-failed",
        durationMs: Date.now() - started, truncated: false,
      });
      return;
    }

    let out = "";
    let err = "";
    /** 用户中止。与超时分开记，结论不同。 */
    let aborted = false;

    /**
     * 杀整个进程组：`sandbox-exec` → `/bin/sh -c` → 命令的子孙。
     * 只杀 sandbox-exec 会让 sh 和命令变孤儿继续跑。
     * 组杀失败（ESRCH 之外的错误）退回单杀并记下，不静默。
     */
    let killDegraded = "";
    const killTree = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
          killDegraded = `未能终止子进程组（${(e as Error).message}），可能有进程残留`;
        }
      }
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    };

    const timer = setTimeout(() => {
      killTree();
      const body = (out + err).slice(0, MAX_OUT);
      done({
        ok: false,
        output: `${body}\n\n[seatbelt 超时（${cfg.timeoutSec}s），已强制终止]`.trim(),
        exitCode: null, sandboxed: true, reason: "timeout",
        durationMs: Date.now() - started, truncated: (out + err).length > MAX_OUT,
      });
    }, timeoutMs);

    /**
     * 用户中止 → SIGKILL 整个进程组，结论写成 aborted。
     */
    const onAbort = () => {
      if (child.exitCode !== null) return;
      aborted = true;
      killTree();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    /** 已经 aborted 的信号不会补发事件，这里补一次检查。 */
    if (signal?.aborted) onAbort();
    const cleanup = () => signal?.removeEventListener("abort", onAbort);

    /**
     * 增量推送：stdout/stderr 混在一起按到达顺序给。
     *
     * 为什么不分流：模型看的是"命令的完整对话"，终端里也是混着来的；
     * 分开推会让 SDK 侧多一层合并逻辑，反而容易把顺序搞乱。
     */
    child.stdout?.on("data", (d) => { out += String(d); onOutput?.(String(d)); });
    child.stderr?.on("data", (d) => { err += String(d); onOutput?.(String(d)); });
    child.on("error", (e) => {
      clearTimeout(timer);
      done({
        ok: false, output: `seatbelt 进程错误：${e.message}`,
        exitCode: null, sandboxed: false, reason: "spawn-error",
        durationMs: Date.now() - started, truncated: false,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();

      /**
       * 中止优先判：SIGKILL 后 code 是 null（或信号值），不拦会被当成
       * "命令异常结束"或误判成 126「沙箱没起来」—— 后者尤其坏，它会让
       * 调用方认为隔离失效，而真实原因是用户自己点了停止。
       */
      if (aborted) {
        const body = (out + err).slice(0, MAX_OUT);
        done({
          ok: false,
          output: `${body}\n\n[命令被用户中止，已强制终止]${killDegraded ? `\n[注意] ${killDegraded}` : ""}`.trim(),
          exitCode: null, sandboxed: true, reason: "aborted",
          durationMs: Date.now() - started, truncated: (out + err).length > MAX_OUT,
        });
        return;
      }

      /**
       * ★ 126 是「沙箱没起来」，不是「命令失败」。
       *
       * 这两个含义必须分开：前者要 fail-closed（不重试、明确拒绝），
       * 后者是正常的业务失败（命令自己跑挂了，用户可以修）。
       * 混在一起会导致"沙箱失效却报告成命令失败"，用户以为改改命令就行。
       */
      if (code === 126) {
        done({
          ok: false,
          output: `seatbelt 沙盒未能应用，命令**未执行**：${err.trim().slice(0, 300)}`,
          exitCode: null, sandboxed: false, reason: "seatbelt-apply-failed",
          durationMs: Date.now() - started, truncated: false,
        });
        return;
      }
      if (code === 125) {
        done({
          ok: false,
          output: `seatbelt profile 不可读，命令**未执行**：${err.trim().slice(0, 200)}`,
          exitCode: null, sandboxed: false, reason: "profile-unreadable",
          durationMs: Date.now() - started, truncated: false,
        });
        return;
      }

      const all = out + err;
      const truncated = all.length > MAX_OUT;

      /**
       * ★ 被拒检测：把"沙箱挡了"翻译成模型能据以行动的话。
       *
       * 为什么必须在**这一层**做：seccomp/seatbelt 的拒绝只表现为
       * `Operation not permitted` + 退出码非 0，与"命令自己写错"完全同形。
       * 模型看不到区别就只会换写法重试，而内核拒绝是确定性的 —— 重试
       * 必然再失败，整轮就耗在死循环里（这正是 Codex 用
       * `is_likely_sandbox_denied` 要解决的问题）。
       */
      const policyView: DenialPolicyView = {
        mode: "seatbelt",
        allowNetwork: cfg.allowNetwork === true,
        autonomous,
      };
      const decision = classifyDenial(truncated ? all.slice(0, MAX_OUT) : all, code, policyView);

      done({
        // 判定为"被拒"时 ok 保持 false（命令确实没成功），
        // 但输出改写成可行动的版本；denial 字段供门禁/UI 单独取用。
        ok: code === 0,
        output: applyDenialRewrite(truncated ? all.slice(0, MAX_OUT) : all, decision),
        exitCode: code,
        // 走到这里说明沙盒真的应用了（126/125 已在上方拦掉）
        sandboxed: true,
        durationMs: Date.now() - started,
        truncated,
        denial: decision.denied ? decision : undefined,
      });
    });
  });
}
