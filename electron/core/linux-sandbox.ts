/**
 * Linux 沙箱后端 —— 用 bubblewrap（bwrap）在命名空间里跑命令。
 *
 * ## 为什么是 bwrap
 *
 * 三种可选路径，逐个说清为什么不选：
 *   · **Landlock**：内核 5.13+ 才有，只约束文件访问，不管 PID/IPC 命名空间；
 *     且要自己写 syscall（无 libc 封装），失败面大。Codex 用它，但它有
 *     一整套 Rust FFI 在维护。
 *   · **seccomp**：只能过滤 syscall 号与数值参数，管不了"访问哪个路径"。
 *   · **Docker**：Cortex 已有这条通道，但它要 daemon、要镜像、启动 ~1s，
 *     不适合"每敲一条命令"。
 *
 * bwrap 是 Linux 上唯一"零 daemon + 一次 exec"就能做完整命名空间隔离的
 * 成熟工具（Flatpak 生产在用）。代价是**必须预装**：没装就直接拒绝，
 * 绝不回落宿主（fail-closed，与 seatbelt 通道同一姿态）。
 *
 * ## 能力边界（必须如实说，不能假装）
 *
 * bwrap 能给：
 *   · 只读 rootfs（`--ro-bind / /`），只有显式 bind 的路径可写
 *   · 独立 PID/IPC/UTS 命名空间（`--unshare-pid --unshare-ipc --unshare-uts`）
 *   · 断网（`--unshare-net`）
 *   · 新会话（`--new-session`，防 TIOCSTI 注入）
 *   · 私有 /tmp（`--tmpfs /tmp`；注意 bwrap 只有 `--tmpfs`，**没有 `noexec`**）
 *
 * bwrap **做不到**：
 *   · 「可读不可写」在 bind 层天然支持（`--ro-bind`）
 *   · 「可写不可删」**表达不出来** —— 写与删同属目录项变更，同一个 bind
 *     必然同时允许或同时禁止。这种组合如实降级成只读，并写进 `degraded`
 *     （与 docker 通道的 mount 降级同一处理，不假装满足）
 *   · **进程白名单拦截**：没有等价于 seatbelt `deny process-exec` 的手段。
 *     只能靠"rootfs 里没有该程序"，但用户自己的工作区里可能有 ——
 *     所以这里**不做**进程策略，绝不声称"已禁止运行 xxx"
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
/**
 * `DEFAULT_SANDBOX_CONFIG` 必须是**值导入**（不是 import type）：
 * 要读它的 `memoryMB`/`cpus`/`pidsLimit` 来判断"用户是否改过默认值"。
 * `MountRule` 在实现里没用到（只用 SandboxConfig 的 shapes），保留 type 即可。
 */
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "./sandbox-policy.js";

/** bwrap 在常见发行版里的落点。PATH 里没有时按此顺序探测。 */
const BWRAP_CANDIDATES = [
  "bwrap",
  "/usr/bin/bwrap",
  "/usr/local/bin/bwrap",
  "/usr/libexec/bwrap",
  "/var/lib/flatpak/bwrap",
];

export interface BwrapProbe {
  ok: boolean;
  bin: string;
  error?: string;
}

/**
 * 探测 bwrap 是否真的**可用**（不只是存在）。
 *
 * 只查 `--version` 不够：某些发行版装了 bwrap 但未启用 user namespace
 * （`kernel.unprivileged_userns_clone=0`），此时 exec 会失败而 `--version`
 * 正常。所以这里跑一次真实的最小沙箱，判据是"能跑通一条 echo"。
 *
 * 结果**不缓存**：容器/环境可能在会话期间变化（如用户现装的 bwrap），
 * 缓存会让"刚装好却还报不可用"。bwrap 探测是一次 exec，代价可接受。
 */
export function probeBwrap(): BwrapProbe {
  if (process.platform !== "linux") {
    return { ok: false, bin: "", error: "bwrap 仅 Linux 可用" };
  }
  const bin = BWRAP_CANDIDATES.find((p) => {
    if (!p.includes("/")) return true; // 裸名交给 PATH
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!bin) {
    return {
      ok: false, bin: "",
      error: "未找到 bwrap（安装：Debian/Ubuntu 用 apt install bubblewrap；"
        + "Fedora 用 dnf install bubblewrap）",
    };
  }
  try {
    const out = execFileSync(bin, [
      "--ro-bind", "/", "/",
      /**
       * 自检这里用 `--unshare-all` 是**对的**，与 buildBwrapArgs 里
       * 刻意不用它并不矛盾：
       *   · 自检只要证明"能建命名空间"（含 net，条件更苛刻 → 更可信）
       *   · 真正执行时给网就不能隔离 net，否则访问不到宿主上的出网代理
       *     （实测见 buildBwrapArgs 里的说明）
       * 两处意图不同，所以写法不同。
       */
      "--unshare-all",
      "--die-with-parent",
      "--", "/bin/sh", "-c", "echo BWRAP_PROBE_OK",
    ], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
    if (!out.includes("BWRAP_PROBE_OK")) {
      return { ok: false, bin, error: `bwrap 自检输出异常：${out.trim().slice(0, 120)}` };
    }
    return { ok: true, bin };
  } catch (e) {
    const err = e as { status?: number; stderr?: string; message?: string };
    const stderr = String(err.stderr ?? err.message ?? "").trim();
    /**
     * user namespace 未启用是**最常见的失败**，单独给可操作提示。
     * 否则用户看到一句 "bwrap: No permissions to creating new namespace"
     * 完全不知道该怎么改。
     */
    const hint = /namespace/i.test(stderr)
      ? "\n（常见原因：未启用非特权 user namespace。临时解法 "
        + "`sysctl -w kernel.unprivileged_userns_clone=1`，"
        + "容器内运行还需宿主 --privileged 或放开 seccomp）"
      : "";
    return { ok: false, bin, error: `bwrap 自检失败（退出码 ${err.status ?? "?"}）：${stderr.slice(0, 200)}${hint}` };
  }
}

/** 真实路径解析（bwrap 的 bind 目标必须存在，否则直接报错退出）。 */
function realPath(p: string): string {
  const abs = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export interface BwrapArgsResult {
  args: string[];
  /** 想要的语义 ≠ 实际给的语义（如"可写不可删"降级成只读）。 */
  degraded: string[];
}

/**
 * 把沙箱配置翻译成 bwrap 参数（纯函数，可单测）。
 *
 * 顺序有讲究：先只读挂 rootfs，再逐个 bind 可写路径 —— 后 bind 覆盖前者。
 */
export function buildBwrapArgs(
  command: string,
  hostWorkspace: string,
  cfg: SandboxConfig,
  proxyEnv?: { url: string },
): BwrapArgsResult {
  const degraded: string[] = [];
  const ws = realPath(hostWorkspace);

  const args: string[] = [
    /* rootfs 整体只读：此后任何写入都必须来自显式的可写 bind */
    "--ro-bind", "/", "/",
    /* 私有 /dev：只给必要设备，不暴露宿主 /dev */
    "--dev", "/dev",
    "--proc", "/proc",
    /* 私有临时区：不映射宿主 /tmp（否则等于给了一个可写面） */
    "--tmpfs", "/tmp",
    /**
     * ★ 命名空间隔离**不能用 `--unshare-all`**，必须逐项列。
     *
     * ## 为什么（实测，2026-11-08）
     *
     * `--unshare-all` 含 `--unshare-net`，会新建**独立的网络命名空间**。
     * 那里面有自己的回环，**不是宿主的** —— 实测：
     *
     *   · 不 unshare-net  → bwrap 内 `wget 127.0.0.1:18099` 打到宿主服务，HIT
     *   · --unshare-all   → `Connection refused`（连的是它自己的空回环）
     *
     * 后果很直接：给网时要让流量经**宿主上的出网代理**做域名裁决，而
     * unshare-all 下根本连不到那个代理 —— 于是"允许出网"要么完全不通，
     * 要么只能绕开代理直连（等于没有域名管控）。
     *
     * 所以按需分开：PID / IPC / UTS / 用户 始终独立（互不窥探、互不干扰），
     * 网络命名空间只在**确实不需要网络**时才独立。给网时共用宿主网络栈，
     * 由代理承担域名裁决 —— 与 seatbelt 通道同一思路。
     */
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    /* 父进程死了就一起死，不留孤儿 */
    "--die-with-parent",
    /* 新会话：防 TIOCSTI 把按键注入父终端 */
    "--new-session",
    /* 工作目录与 HOME 都指向工作区，避免工具往宿主 $HOME 写缓存 */
    "--chdir", ws,
    "--setenv", "HOME", ws,
    "--setenv", "TMPDIR", "/tmp",
  ];

  /* 工作区可写（先 ro-bind / 之后必须再 bind 一次才能写） */
  if (fs.existsSync(ws)) {
    args.push("--bind", ws, ws);
  } else {
    degraded.push(`工作区 ${ws} 不存在，未授予写权限`);
  }

  /* 附加挂载：per-op 授权翻译 */
  for (const m of cfg.mounts ?? []) {
    if (m.read === false) continue; // 不给读 = 不挂载（路径在沙箱里不存在）
    const src = realPath(m.path);
    if (!fs.existsSync(src)) {
      degraded.push(`挂载源 ${src} 不存在，已跳过`);
      continue;
    }
    if (m.write === true && m.delete === true) {
      args.push("--bind", src, src);
    } else {
      /**
       * 写和删同属目录项变更 —— bind 层只能"都行"或"都不行"，表达不了
       * "可写不可删"。如实降级成只读并记进 degraded。
       */
      if (m.write === true && m.delete === false) {
        degraded.push(`${src}：要求「可写不可删」，bwrap 无法表达，已降级为只读`);
      }
      args.push("--ro-bind", src, src);
    }
  }

  /**
   * ★ 资源上限：bwrap **做不到**，必须如实告知而不是静默忽略。
   *
   * 实测（bwrap 0.12.0）：`--help` 里没有任何 rlimit / memory / cpu 参数，
   * 只有 `--unshare-cgroup`（那是**命名空间**，不是限制）。bwrap 的设计
   * 目标就是"建命名空间隔离"，资源限额属于容器运行时（cgroup）的职责。
   *
   * 为什么不静默忽略：用户在设置页填了 1024MB / 2 CPU / 256 pids，
   * 界面又显示"资源上限"，于是他会相信有个 1G 的护栏。真跑一个吃 8G 的
   * 构建时内存直接打满 —— 那时才发现护栏不存在，而"以为有"比"知道没有"
   * 危险得多。
   *
   * 只在用户**真的设了非默认值**时提示：默认配置下每次都刷一句
   * "不支持"属于噪声，会训练人忽略这类提示。
   */
  const wantsLimits =
    (cfg.memoryMB != null && cfg.memoryMB !== DEFAULT_SANDBOX_CONFIG.memoryMB)
    || (cfg.cpus != null && cfg.cpus !== DEFAULT_SANDBOX_CONFIG.cpus)
    || (cfg.pidsLimit != null && cfg.pidsLimit !== DEFAULT_SANDBOX_CONFIG.pidsLimit);
  if (wantsLimits) {
    degraded.push(
      `资源上限（${cfg.memoryMB}MB / ${cfg.cpus} CPU / ${cfg.pidsLimit} pids）在 bwrap 下不生效`
      + "：bwrap 没有 rlimit/cgroup 参数，需要资源限额请改用 Docker 沙箱",
    );
  }

  /**
   * 断网。
   *
   * 只在**不给网**时 unshare net —— 见上方命名空间那段的实测说明。
   * 给网时共用宿主网络栈，域名裁决由宿主上的出网代理承担。
   */
  if (!cfg.allowNetwork) {
    args.push("--unshare-net");
  }

  /**
   * 出网代理：bwrap 共享宿主网络栈（未 --unshare-net 时），所以
   * 127.0.0.1 就是宿主 —— 与 docker 的 host.docker.internal 不同。
   * 大小写两套都设，理由同 docker 通道（不同工具读不同大小写）。
   */
  if (proxyEnv) {
    for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]) {
      args.push("--setenv", k, proxyEnv.url);
    }
    /**
     * `no_proxy` 必须放本地回环。
     *
     * 不放的话，程序访问 127.0.0.1 上的本地服务（开发服务器、数据库）
     * 也会被塞进代理 —— 而代理只做域名裁决与转发，本地端口根本不通，
     * 表现为"本地服务突然连不上"。这与 seatbelt 通道保持同一组变量。
     */
    for (const k of ["no_proxy", "NO_PROXY"]) {
      args.push("--setenv", k, "localhost,127.0.0.1");
    }
    args.push("--setenv", "CORTEX_EGRESS_PROXY_PORT", new URL(proxyEnv.url).port);
  }

  args.push("--", cfg.shell === "bash" ? "/bin/bash" : "/bin/sh", "-c", command);
  return { args, degraded };
}

/* ─────────────────────────── 执行层 ─────────────────────────── */

const MAX_OUT = 60_000;

/**
 * 在 bwrap 沙箱里执行一条命令。
 *
 * 结构与 seatbelt 通道逐条对齐（先探再用、超时、截断、126 区分、被拒检测），
 * 因为两者对调用方必须是**同一种契约**：`SandboxRunResult` 里的
 * `sandboxed` / `reason` / `denial` 语义完全一致，上层不需要按平台分支。
 */
export async function runInBwrap(
  command: string,
  hostWorkspace: string,
  cfg: SandboxConfig,
  autonomous = false,
  /**
   * 出网代理地址（`http://127.0.0.1:PORT`），有值才注入。
   *
   * bwrap 在未 `--unshare-net` 时共享宿主网络栈，所以 127.0.0.1 就是宿主，
   * 代理地址可直接用 —— 与 docker 的 host.docker.internal 不同。
   *
   * 不传它的后果：allowNetwork=true 等于**直连全网**，egress 规则一条不生效。
   * 已知缺口：不认 http_proxy 的裸 socket 程序仍会直连（与 docker 通道一致）。
   */
  proxyUrl?: string,
  /**
   * 增量输出回调（可选）。同 seatbelt 通道：只在 bwrap **确认可用之后**
   * 才会被调用，不会用来传递"沙箱没起来"的错误。
   */
  onOutput?: (chunk: string) => void,
  /**
   * 用户中止信号（可选）。abort → SIGKILL bwrap，配合 `--die-with-parent`
   * 连带终止它启动的命令；结论写成 reason: "aborted"。
   */
  signal?: AbortSignal,
): Promise<import("./sandbox-exec.js").SandboxRunResult> {
  const { spawn } = await import("node:child_process");
  const { classifyDenial, applyDenialRewrite } = await import("./denial.js");
  const started = Date.now();

  if (!hostWorkspace || !fs.existsSync(hostWorkspace)) {
    return {
      ok: false, output: `会话工作区不存在：${hostWorkspace || "(空)"}`,
      exitCode: null, sandboxed: false, reason: "no-workspace",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  /**
   * ★ 先探再用 —— 与 seatbelt 同一条不变量。
   *
   * bwrap 存在但 user namespace 不可用时，命令若仍被执行，用户就在
   * 「以为隔离了」的前提下产生了真实副作用。这是最坏的安全态。
   */
  const probe = probeBwrap();
  if (!probe.ok) {
    return {
      ok: false,
      output: `bwrap 不可用，命令**未执行**：${probe.error ?? "未知原因"}`,
      exitCode: null, sandboxed: false, reason: "bwrap-unavailable",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  const { args, degraded } = buildBwrapArgs(command, hostWorkspace, cfg, proxyUrl ? { url: proxyUrl } : undefined);
  const timeoutMs = Math.max(1, cfg.timeoutSec) * 1000;

  return new Promise((resolve) => {
    let settled = false;
    const done = (r: import("./sandbox-exec.js").SandboxRunResult) => {
      if (settled) return;
      settled = true;
      /**
       * 降级说明必须附在输出里：用户设了"可写不可删"却拿到只读，
       * 不说清会以为是程序坏了。
       */
      if (degraded.length > 0) {
        r.degraded = [...(r.degraded ?? []), ...degraded];
        r.output = `${r.output}\n\n[策略说明] ${degraded.join("；")}`.trim();
      }
      resolve(r);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(probe.bin, args, {
        cwd: hostWorkspace,
        stdio: ["ignore", "pipe", "pipe"],
        /**
         * ★ detached 为了**能整组杀掉**（不 unref，父进程照旧等 close）。
         *
         * bwrap 下面还有 shell 和命令的子孙。虽然 `--die-with-parent` 会在
         * bwrap 死时连带清理，但那依赖 bwrap 自己收到并处理信号 —— SIGKILL
         * 是不可捕获的，bwrap 可能来不及执行清理。开 detached 后用
         * `process.kill(-pid)` 把整组一起杀死，不依赖 bwrap 的配合。
         */
        detached: true,
        /**
         * 环境变量**不整体继承**：宿主 env 里可能带 token/密钥，
         * 沙箱内的进程没必要看得到。只透传执行必需的最小集。
         */
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          LANG: process.env.LANG ?? "C.UTF-8",
          TERM: process.env.TERM ?? "dumb",
          /**
           * 代理变量已在 buildBwrapArgs 里用 --setenv 写进 bwrap 参数
           * （bwrap 会清空继承的环境），这里不再重复加 —— 加了两处容易
           * 出现"改了其中一处以为生效"的漂移。
           */
        },
      });
    } catch (e) {
      done({
        ok: false, output: `启动 bwrap 失败：${(e as Error).message}`,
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
     * 杀整个进程组：bwrap → shell → 命令的子孙。
     *
     * `--die-with-parent` 依赖 bwrap 处理信号，而 SIGKILL 不可捕获，
     * 所以不能只杀 bwrap 一个。detached 让 child 成为组长，`-pid` 即整组。
     * 组杀失败退回单杀并记下，不静默。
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
      done({
        ok: false,
        output: `${(out + err).slice(0, MAX_OUT)}\n\n[bwrap 超时（${cfg.timeoutSec}s），已强制终止]`.trim(),
        exitCode: null, sandboxed: true, reason: "timeout",
        durationMs: Date.now() - started, truncated: false,
      });
    }, timeoutMs);

    /**
     * 用户中止 → SIGKILL 整个进程组。结论写成 aborted。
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

    child.stdout?.on("data", (d) => { out += String(d); onOutput?.(String(d)); });
    child.stderr?.on("data", (d) => { err += String(d); onOutput?.(String(d)); });
    child.on("error", (e) => {
      clearTimeout(timer);
      cleanup();
      done({
        ok: false, output: `bwrap 进程错误：${e.message}`,
        exitCode: null, sandboxed: false, reason: "spawn-error",
        durationMs: Date.now() - started, truncated: false,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      const all = out + err;
      const truncated = all.length > MAX_OUT;
      const body = truncated ? all.slice(0, MAX_OUT) : all;

      /**
       * 中止优先判。
       *
       * 不先判的话，SIGKILL 会让 code 变成 137/null，而 bwrapSelfError 的
       * 正则又可能命中（被杀时 bwrap 会打印 `bwrap: ` 前缀的错误），于是
       * 用户主动停止被报成"沙箱环境不支持" —— 他会去查 bwrap 版本，
       * 而真实原因是他自己点了停止。
       */
      if (aborted) {
        done({
          ok: false,
          output: `${body}\n\n[命令被用户中止，已强制终止]${killDegraded ? `\n[注意] ${killDegraded}` : ""}`.trim(),
          exitCode: null, sandboxed: true, reason: "aborted",
          durationMs: Date.now() - started, truncated,
        });
        return;
      }

      /**
       * ★ 区分「沙箱没起来」与「命令失败」。
       *
       * bwrap 自己失败时的 stderr 有固定前缀（`bwrap: `），而用户命令的
       * stderr 不会有。混在一起会把"环境不支持"报成"你的命令写错了"，
       * 用户改一晚上命令也不会好。
       */
      const bwrapSelfError = /^bwrap: /m.test(body) && code !== 0;

      if (bwrapSelfError) {
        done({
          ok: false,
          output: `bwrap 沙箱未能建立，命令**未执行**：${body.trim().slice(0, 300)}`,
          exitCode: null, sandboxed: false, reason: "bwrap-error",
          durationMs: Date.now() - started, truncated: false,
        });
        return;
      }

      const decision = classifyDenial(body, code, {
        /**
         * 传真实模式 `bwrap`，不借用 `docker`。
         *
         * 借用时 `classifyDenial` 只关心"是否 off"，行为上没差别 —— 但那是
         * **当下的巧合**：一旦以后按 mode 生成不同措辞（比如提示"容器内"），
         * 借用就会让 bwrap 的报错说成 Docker，用户去查 Docker 永远查不到。
         * 类型已经支持 bwrap，就没理由说谎。
         */
        mode: "bwrap",
        allowNetwork: cfg.allowNetwork === true,
        autonomous,
      });

      done({
        ok: code === 0,
        output: applyDenialRewrite(body, decision),
        exitCode: code,
        sandboxed: true,
        durationMs: Date.now() - started,
        truncated,
        denial: decision.denied ? decision : undefined,
      });
    });
  });
}
