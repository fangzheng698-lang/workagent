/**
 * 沙箱执行层 —— 把 bash 命令投进容器执行（对齐 WorkBuddy 的「沙箱」语义）。
 *
 * ## 为什么要做到这一层
 *
 * Cortex 之前只有**策略级**管控：路径守卫拦越界、审批闸问用户、
 * 安全规则库里写 deny。这些全是"在宿主上跑，事后/事前判定"——
 * 命令一旦执行，它看到的仍是**整个宿主机**：`cat ~/.ssh/id_rsa`
 * 只要用户点了"允许"就真的读走了。
 *
 * WorkBuddy 的沙箱是**内核级强制**：`tsbx_rules.json` 里
 * `read=deny|write=deny|delete=deny` 由 native 层强制执行，
 * 模型怎么绕都绕不过（不是我们的正则说了算）。
 *
 * ## Cortex 用什么实现强制隔离
 *
 * 三个候选，逐个说清为什么选 Docker：
 *
 *   · **macOS seatbelt（sandbox-exec）** —— 系统自带、零依赖，但本机
 *     实测 `sandbox_apply: Operation not permitted`（连 `(allow default)`
 *     都失败），说明宿主进程本身已在无 sandbox_apply 权限的沙箱内。
 *     这是环境事实，不是代码问题 —— 不能拿它当基线。
 *   · **bubblewrap** —— 平台侧在用，但 macOS 无此设施（Linux-only）。
 *   · **Docker** —— 本机 29.7.2 可用，隔离是内核级的（namespace + cgroup
 *     + 只读 rootfs + 网络命名空间断开），且跨平台一致。**选它**。
 *
 * ## 强制边界（不是"建议"，是内核拒绝）
 *
 *   --network none              无网络命名空间出口（DNS 都解析不了）
 *   --read-only                 rootfs 只读，只有 /ws 与 /tmp 可写
 *   --cap-drop ALL              丢掉全部 Linux capabilities
 *   --security-opt no-new-privileges  禁止 setuid 提权
 *   --pids-limit                防 fork 炸弹
 *   --memory / --cpus           资源上限
 *   -v <ws>:/ws:rw              只有会话目录可见；**宿主机其他路径不存在**
 *
 * 这不是策略模拟：`/tmp/secret.txt` 在容器里 `No such file`，
 * 因为那个路径从未被挂进去（实测见 verify-sandbox.mjs）。
 */

import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import {
  startEgressProxy,
  type EgressProxyHandle,
} from "../plugins/enterprise/egress-proxy.js";
import { SANDBOX_WORKDIR, type MountRule, type ProcessPolicy, type SandboxConfig } from "./sandbox-policy.js";
/**
 * `denial` 类型来自 denial.ts（纯函数模块，零依赖、零 IO）。
 * 运行时也要用它的 `classifyDenial`：被拒的判定必须和 seatbelt 通道
 * 走**同一份**签名表，各写一套会导致"容器里被拦说可以提权、宿主上被拦
 * 说环境不支持"这种自相矛盾的口径。
 */
import type { DenialDecision } from "./denial.js";
import { classifyDenial, applyDenialRewrite } from "./denial.js";

/**
 * 向后兼容再导出。
 *
 * 类型常量的**唯一定义**在 sandbox-policy.ts（叶子模块，用于切断
 * security-center ↔ sandbox-exec ↔ egress-proxy 的循环依赖），
 * 但这里再导出一份，让老引用点 `./sandbox-exec.js` 的调用方不用改。
 * 少了这层再导出，共享文件里的旧 import 会取到 undefined。
 */
export { DEFAULT_SANDBOX_CONFIG, SANDBOX_WORKDIR, type SandboxConfig } from "./sandbox-policy.js";

/**
 * 把 per-op 挂载授权翻译成 docker 参数（纯函数，安全契约的核心）。
 *
 * 返回 `args` 与 `degraded`：后者列出"用户想要的语义 ≠ 实际能给的语义"
 * 的条目。这样界面与审计都能如实说明，而不是让人以为要什么有什么。
 *
 * ## 为什么必须校验路径存在
 *
 * 实测：`docker run -v /tmp/不存在:/x:ro` 会在**宿主上自动创建**那个
 * 目录。也就是用户写错一个路径，我们就在他机器上凭空造了个目录 ——
 * 副作用不可接受。所以不存在的路径直接跳过并记进 degraded。
 */
export function buildMountArgs(
  mounts: MountRule[],
  home: string,
  expand = (p: string) => (p.startsWith("~/") ? `${home}/${p.slice(2)}` : p),
): { args: string[]; degraded: string[]; active: number } {
  const args: string[] = [];
  const degraded: string[] = [];
  let active = 0;

  mounts.forEach((m, i) => {
    const hostPath = expand((m.path ?? "").trim());
    if (!hostPath) return;

    if (!fs.existsSync(hostPath)) {
      /**
       * 不存在就跳过 —— 绝不让 docker 替我们创建目录。
       * 记进 degraded 让用户知道这条没生效（静默忽略等于骗人）。
       */
      degraded.push(`${hostPath}：宿主路径不存在，已跳过（不会自动创建）`);
      return;
    }

    const target = (m.target ?? "").trim() || `/mnt/m${i}`;
    const wantRead = m.read !== false;
    const wantWrite = m.write === true;
    const wantDelete = m.delete === true;

    if (!wantRead) {
      // 连读都不给：唯一正确的做法是不挂载（挂进去就必然可读）
      degraded.push(`${hostPath}：未授予读权限，已按不挂载处理`);
      return;
    }

    /**
     * 写与删**同属目录项变更**，同一个挂载点必然同时允许或同时禁止
     * （内核 mount 语义，不是我们的取舍）。所以：
     *   · 要写不要删 / 要删不要写 → 只能降级成 ro（更严的一侧）
     * 这里选择"更严的一侧"：宁可让它删不掉，也不放宽到可改。
     */
    const canRw = wantWrite && wantDelete;
    if (wantWrite !== wantDelete) {
      degraded.push(
        `${hostPath}：写=${wantWrite} 删=${wantDelete} 无法分开表达（同一挂载点），已按只读挂载`,
      );
    }

    args.push("-v", `${hostPath}:${target}:${canRw ? "rw" : "ro"}`);
    active++;
  });

  return { args, degraded, active };
}

/**
 * 探测镜像里存在哪些程序（在容器内跑 `command -v`）。
 *
 * 为什么在容器里探而不是在宿主查：宿主有 curl/git 不代表镜像里有，
 * 反过来镜像里有裸 busybox 工具宿主也可能没有。**必须以容器内为准**。
 */
export function probeBinaries(
  image: string,
  names: string[],
  timeoutSec = 30,
): { present: string[]; absent: string[] } {
  const list = names.filter((n) => /^[A-Za-z0-9._+-]+$/.test(n)); // 防注入：只允许普通命令名
  if (list.length === 0) return { present: [], absent: [] };
  const script = list.map((n) => `command -v ${n} >/dev/null 2>&1 && echo "HAS:${n}" || echo "MISS:${n}"`).join("; ");
  try {
    const out = execFileSync(
      "docker",
      ["run", "--rm", "--network", "none", "--entrypoint", "/bin/sh", image, "-c", script],
      { encoding: "utf8", timeout: timeoutSec * 1000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const present: string[] = [];
    const absent: string[] = [];
    for (const line of out.split("\n")) {
      const t = line.trim();
      if (t.startsWith("HAS:")) present.push(t.slice(4));
      else if (t.startsWith("MISS:")) absent.push(t.slice(5));
    }
    return { present, absent };
  } catch {
    return { present: [], absent: [] };
  }
}

/**
 * 进程策略校验。
 *
 * ## 这里到底能强制什么
 *
 * · `denied` 命中（镜像里**真有**那个程序）→ **拒绝执行**，并说明原因。
 *   这是能强制的：不是在拦它调用，而是拒绝在"具备该能力"的环境里跑。
 * · `allowed` 缺失（镜像里没有）→ 只告警，不阻断。用户可能只是还没装。
 *
 * ## 不能强制什么（写清楚，避免虚假安全感）
 *
 * "不许运行某个已存在的程序"在容器内**做不到可靠强制**：wrapper 检查
 * 首词会被 `a; b` 复合命令绕过（实测），seccomp 无法比较 execve 的
 * 字符串参数，noexec 只管挂载点。所以这里绝不宣称"已禁止运行 xxx"，
 * 只做环境裁剪。真要彻底禁用某个程序，正确做法是换镜像。
 */
export function checkProcessPolicy(
  image: string,
  policy: ProcessPolicy,
): { ok: boolean; reason?: string; warnings: string[] } {
  if (!policy.enabled) return { ok: true, warnings: [] };
  const names = [...new Set([...policy.allowed, ...policy.denied].filter(Boolean))];
  if (names.length === 0) return { ok: true, warnings: [] };

  const { present, absent } = probeBinaries(image, names);
  const hit = policy.denied.filter((n) => present.includes(n));
  const warnings = policy.allowed
    .filter((n) => absent.includes(n))
    .map((n) => `镜像里没有 ${n}（声明要用，但缺失）`);

  if (hit.length > 0) {
    return {
      ok: false,
      reason:
        `进程策略拒绝执行：镜像 ${image} 里存在被声明为不应存在的程序 ${hit.join("、")}。` +
        `请换一个不含这些程序的镜像（环境裁剪是唯一可靠手段）。`,
      warnings,
    };
  }
  return { ok: true, warnings };
}

/**
 * 组装 docker 参数（纯函数，可单测 —— 这是安全契约最该被锁死的部分）。
 *
 * @param hostWorkspace 宿主机上的会话目录（只挂这一个）
 * @param proxyUrl 容器用来访问宿主代理的地址（http://host.docker.internal:PORT）
 */
export function buildDockerArgs(
  command: string,
  hostWorkspace: string,
  cfg: SandboxConfig,
  name = `cortex-sbx-${Date.now()}`,
  proxyUrl?: string,
): string[] {
  /**
   * ★ 出网已开启且要按域名裁决时，追加必要的 capabilities，并在容器内
   *   用 iptables 封掉到代理之外的所有出站 —— 这是唯一能堵住
   *   "裸 socket 绕过代理"的手段。
   *
   * ## 问题
   *
   * `http_proxy` 只能约束**认它的程序**。`node net.connect()`、Go 的裸
   * `net.Dial`、自写 socket 的程序都直接出网，代理一条记录都没有。
   * 实测确认（2026-11-08）：设置 http_proxy 后裸连 IP，代理 SEEN=[]，
   * 命令照样直连成功。
   *
   * ## 三个能力的依据（逐个实测过）
   *
   *   · NET_ADMIN：`--cap-drop ALL` 时容器内 `iptables -L` 报
   *     "Permission denied (you must be root)"；加上可用
   *   · SETUID + SETGID：架完规则要 `su node` 降权，这两个缺一不可
   *     （缺则 `su: can't set groups: Operation not permitted`）
   *
   * `--cap-add X --cap-drop ALL` 的**顺序无关**，Docker 最终是按白名单
   * 只保留显式 add 的那几个（实测确认）。
   *
   * ## 只在真的启用出网管控时才加
   *
   * 断网（--network none）或未启用 egress 时没有理由多给这三个能力，
   * 那时维持 `--user 1000:1000` + 纯 `--cap-drop ALL`。
   */
  const needNetGuard = cfg.allowNetwork && cfg.egress?.enabled === true && proxyUrl != null;

  const args = [
    "run", "--rm",
    "--name", name,
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(Math.max(16, cfg.pidsLimit)),
    "--memory", `${Math.max(64, cfg.memoryMB)}m`,
    "--cpus", String(Math.max(0.1, cfg.cpus)),
    /**
     * 非 root 运行：镜像默认 root，加 --user 后容器内进程无权改系统文件。
     * 用 1000:1000（常见非特权 uid）；若镜像里没有该用户，Docker 仍可用
     * 数字 uid 运行（只要有读权限）—— 失败会显式报错，不静默。
     *
     * ⚠️ 启用 net-guard 时**必须去掉**这一项：那时需要以 root 启动才能
     * 架 iptables，降权改由容器内的 `su node` 完成（脚本末尾 exec）。
     * 若两处都设，docker 会以 uid 1000 启动，iptables 必然失败 ——
     * 而失败只是打印告警，命令照跑，于是缺口静默回来。
     */
    ...(needNetGuard ? [] : ["--user", "1000:1000"]),
    "-v", `${hostWorkspace}:${SANDBOX_WORKDIR}:rw`,
    // 可写的临时区：很多构建/测试需要 /tmp，但绝不映射宿主 /tmp
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m",
    "-w", SANDBOX_WORKDIR,
  ];

  /**
   * net-guard 需要的三个能力（依据见上方 needNetGuard 的说明）。
   *
   * 放在数组之后 push，让 args 开头保持"纯隔离选项"的形状 ——
   * 读者一眼能看到 `--cap-drop ALL` 与这里的 add 是一组取舍。
   */
  if (needNetGuard) {
    args.push("--cap-add", "NET_ADMIN", "--cap-add", "SETUID", "--cap-add", "SETGID");
  }

  /**
   * 附加挂载（会话目录之外，按 per-op 授权）。
   *
   * 放在 tmpfs 之后、镜像之前 —— docker 要求所有选项先于镜像名。
   */
  const extra = buildMountArgs(cfg.mounts ?? [], os.homedir());
  args.push(...extra.args);
  if (!cfg.allowNetwork) args.push("--network", "none");
  /**
   * 出网代理：容器里的 127.0.0.1 是它自己，所以地址必须用
   * Docker Desktop 提供的 host.docker.internal（实测可解析可连通）。
   *
   * 只设置小写 + 大写两套变量：不同工具读的大小写不一致
   * （curl/git 读小写，部分 Go/Rust 程序读大写），少写一套就会出现
   * "策略说拦了、某个工具却能出去"的假象。
   */
  if (proxyUrl) {
    args.push(
      "-e", `http_proxy=${proxyUrl}`,
      "-e", `HTTP_PROXY=${proxyUrl}`,
      "-e", `https_proxy=${proxyUrl}`,
      "-e", `HTTPS_PROXY=${proxyUrl}`,
      // 本机/容器内部地址不走代理，否则容器内互连也被自己拦
      "-e", "no_proxy=localhost,127.0.0.1,host.docker.internal",
      "-e", "NO_PROXY=localhost,127.0.0.1,host.docker.internal",
      /**
       * 单独暴露端口：容器里有些工具不认 http_proxy，但能自己拼代理地址
       * （也让"代理到底在不在"这件事在容器内可查，便于排查与验证）。
       */
      "-e", `CORTEX_EGRESS_PROXY_PORT=${new URL(proxyUrl).port}`,
    );
  }
  args.push(cfg.image);
  /**
   * ★ 启用出网管控时，容器内以 root 起来**先架防火墙、再降权执行**。
   *
   * ## 为什么必须 root
   *
   * iptables 需要 NET_ADMIN，而修改 uid 需要 SETUID/SETGID。实测
   * `--cap-drop ALL` 时 `iptables -L` 直接 "Permission denied"；
   * `--cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --cap-drop ALL`
   * 组合可用（先全丢、再精确加回三个）。
   *
   * ## 为什么不是"一直以 root 跑"
   *
   * 架完规则立刻 `su node` 降回 uid 1000 —— 命令本身仍是非特权用户执行。
   * root 只活在入口脚本的前几十毫秒里，且容器是 --rm 一次性的。
   *
   * ## 只在开启出网管控时才这样做
   *
   * 断网（--network none）或未启用 egress 时，没有任何理由多给三个能力；
   * 那种情况维持原来的 `--user 1000:1000` + `--cap-drop ALL`。
   *
   * 若容器内没有 iptables 或 su，脚本会**打印原因并放行**（不阻断命令），
   * 并把该事实写进输出 —— 让"这层没生效"可见，而不是假装架好了。
   */
  if (needNetGuard && proxyUrl) {
    const guard = buildNetGuardScript(command, new URL(proxyUrl).port, cfg.shell === "bash");
    args.push("sh", "-c", guard);
  } else {
    // 用 printf 把命令原样交给容器内 shell：避免宿主 shell 二次解析
    args.push(cfg.shell === "bash" ? "bash" : "sh", "-c", command);
  }
  return args;
}

/** 容器内降权用的用户名（node 官方镜像内置 uid/gid 1000）。 */
const SANDBOX_USER = "node";

/**
 * 生成容器内的"先架防火墙再降权执行"脚本。
 *
 * ## 规则设计
 *
 *   1. 放行 lo（容器内部通信、代理如果也在容器内）
 *   2. 放行到**宿主代理端口**（唯一允许的出站目的地）
 *   3. 其余 TCP 出站一律 REJECT
 *   4. DNS（UDP 53）也 REJECT —— 域名解析应走代理的 CONNECT，
 *      不该由容器自己解析（否则 DNS 成了信息泄露通道）
 *
 * 用 REJECT 而不是 DROP：REJECT 立刻回 ICMP，程序得到 ECONNREFUSED，
 * 报错直接指向"被拦了"；DROP 会让程序卡到超时，看起来像网络故障。
 *
 * ## 失败处理
 *
 * 每步都 `|| echo ...` 并记录；最终若 iptables 不可用，打印一行
 * `[net-guard] 未生效：<原因>` 后照常执行命令。**不阻断** —— 阻断会让
 * "镜像里没装 iptables"这种小事变成"命令完全跑不了"。
 */
export function buildNetGuardScript(command: string, proxyPort: string, useBash: boolean): string {
  const shell = useBash ? "bash" : "sh";
  /**
   * 命令用 base64 传递，避免引号/换行/`$` 在多层 shell 里被二次解析。
   *
   * 为什么不用 `sh -c "$0"` 传参：`sh -c 'script' arg0 arg1` 里 arg0
   * 是 `$0`，而 `su -c` 的语义又不同 —— 两层嵌套下极易错位，
   * 表现为命令被截断或参数丢失，且报错信息完全看不出原因。
   * base64 是扁平的：编一次、解一次，中间没有解释器插手。
   */
  const b64 = Buffer.from(command, "utf8").toString("base64");
  const runner = `echo ${b64} | base64 -d | ${shell}`;
  /**
   * 规则块用**一个单行 if** 写，不跨行 `&&`。
   *
   * sh 对 `if a && \n b` 的处理依赖续行符；一旦某个实现（busybox sh）
   * 不认，整个脚本语法错误、命令根本不执行 —— 而报错只有
   * `syntax error: unexpected "&&"`，完全看不出是哪一层的问题。
   * 单行写法牺牲一点可读性，换的是"在任何 sh 上都能跑"。
   */
  const rules = [
    "iptables -A OUTPUT -o lo -j ACCEPT",
    `iptables -A OUTPUT -p tcp -d 172.17.0.1 --dport ${proxyPort} -j ACCEPT`,
    "iptables -A OUTPUT -p tcp -j REJECT",
    "iptables -A OUTPUT -p udp --dport 53 -j REJECT",
  ].join(" && ");
  return [
    /* 有 iptables 就架规则；失败只告警不阻断 */
    "if command -v iptables >/dev/null 2>&1; then",
    `  if ${rules} 2>/dev/null; then`,
    `    echo "[net-guard] 已生效：容器出站仅放行代理端口 ${proxyPort}" >&2`,
    "  else",
    '    echo "[net-guard] 未生效：iptables 规则添加失败（域名规则只约束认 http_proxy 的程序）" >&2',
    "  fi",
    "else",
    '  echo "[net-guard] 未生效：容器内没有 iptables（域名规则只约束认 http_proxy 的程序）" >&2',
    "fi",
    /* 降权执行用户命令 */
    `exec su ${SANDBOX_USER} -s /bin/${shell} -c '${runner}'`,
  ].join("\n");
}

/** docker 是否可用（同步探测，结果可缓存）。 */
export function probeDocker(): { ok: boolean; version?: string; error?: string } {
  try {
    /**
     * ⚠️ 必须是**静态 import** 的 execFileSync，不能用 `require()`。
     *
     * 本模块编译成 ESM（package.json 是 "type": "module"），ESM 里没有
     * `require` —— 写成 `require("node:child_process")` 会抛
     * `require is not defined`，被 try/catch 吞成 "docker 不可用"。
     * 后果极隐蔽：界面显示"沙箱不可用"，而真实原因是探测代码自己崩了
     * （verify-sandbox 实测抓到）。
     */
    const out = execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? { ok: true, version: out } : { ok: false, error: "docker 无返回（daemon 未运行？）" };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** 镜像是否已存在（不存在时 run 会尝试 pull，可能很慢，要提前告知）。 */
export function probeImage(image: string): boolean {
  try {
    const out = execFileSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"], {
      encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").map((s) => s.trim()).includes(image);
  } catch {
    return false;
  }
}

export interface SandboxRunResult {
  ok: boolean;
  output: string;
  exitCode: number | null;
  /** 是否真的在沙箱里跑的（false 表示回落宿主 / 未执行）。 */
  sandboxed: boolean;
  /** 未执行或被拒绝时的原因。 */
  reason?: string;
  durationMs: number;
  truncated: boolean;
  /** 本次执行内的出网裁决流水（如「拦截 evil.com:443｜域名命中拒绝规则」）。 */
  egress?: string[];
  /** 挂载授权降级说明（想要的语义 ≠ 实际给的语义）。 */
  degraded?: string[];
  /**
   * 判定为"被沙箱拒绝"时的结论（见 cerebro/denial.ts）。
   *
   * 与 `reason` 的区别：`reason` 是"命令**没被执行**"（沙箱没起来），
   * 这里是"命令执行了但**被挡在路上**"（文件/网络权限）。两者都需要
   * 模型换动作，但换的是不同的动作。
   */
  denial?: DenialDecision;
  /**
   * 是否已经通过 `onOutput` 增量推送过输出。
   *
   * 调用方用它决定"要不要再补一次完整输出"：流式推送过就不必重复；
   * 没推过（通道没接线 / 沙箱启动阶段就失败）则必须补，否则模型看到的是
   * **空输出 + 非零退出码**，完全无从判断发生了什么。
   *
   * 用布尔而不是比较长度：`onOutput` 可能被节流或只推了部分，
   * 长度比较会在"部分推送"时误判为已推送。
   */
  streamed?: boolean;
}

const MAX_OUT = 60_000;

/**
 * docker 基础设施错误特征 —— 命中即表示**容器没起来**，命令并未执行。
 *
 * 这是 fail-closed 的判据，宁可多认几种形态（误判成 infra 的后果是
 * "该跑的命令没跑"，比"以为隔离了其实没隔离"轻得多）。
 */
const INFRA_ERROR_RE = new RegExp(
  [
    "^docker: ",
    "Error response from daemon",
    "Cannot connect to the Docker daemon",
    "Unable to find image",
    "unable to find user",
    "No such image",
    "pull access denied",
    "manifest unknown",
    "permission denied while trying to connect",
  ].join("|"),
  "m",
);

/**
 * 判断一段 docker 输出是否属于"基础设施错误"（容器没起来）。
 *
 * 导出给门禁做**判据核对**：verify-sandbox 拿到真实的 docker 报错文案后，
 * 用同一个函数确认它会被识别成 infra 错误。这样"报错形态变了、正则没跟上"
 * 能被立刻发现，而不是等线上表现为"沙箱没起来却报告执行成功"。
 */
export function isInfraError(output: string): boolean {
  return INFRA_ERROR_RE.test(output);
}

/**
 * 起出网代理并返回收尾函数（三条通道共用）。
 *
 * ## 为什么要抽出来
 *
 * 早先代理只在 docker 分支里起（在分流 return 之后）。seatbelt 与 bwrap
 * 在更前面就 return 了，**永远走不到那段** —— 于是这两种模式下
 * "允许出网"等于"直连整个互联网"，`egress` 里配的域名规则一条都不生效。
 * 而 `egress.enabled` 默认是 false，用户只有主动开启后才以为有管控，
 * 恰恰是"以为管了、其实没管"的最坏形态。
 *
 * 抽成函数后放在分流**之前**，任何新模式只要调它就不会再漏。
 *
 * ## 三家的代理地址不一样
 *
 *   · docker：容器内的 127.0.0.1 是它自己 → 必须用 host.docker.internal
 *   · bwrap / seatbelt：与宿主共享网络栈 → 127.0.0.1 就是宿主
 * 所以 `hostFor(mode)` 交给调用方决定，这里不猜。
 */
async function openEgress(
  cfg: SandboxConfig,
  onLog: (line: string) => void,
): Promise<{ proxy: EgressProxyHandle | null; url?: string; error?: string }> {
  /**
   * 只有"给网 + 开启 egress"时才起代理。
   * 断网时起了也没人用，白占端口与 socket。
   */
  const need = cfg.allowNetwork && cfg.egress?.enabled === true;
  if (!need) return { proxy: null };
  try {
    const proxy = await startEgressProxy(cfg.egress, (d) => {
      onLog(`${d.action === "allow" ? "放行" : "拦截"} ${d.target}｜${d.reason}`);
    });
    return { proxy, url: `http://127.0.0.1:${proxy.port}` };
  } catch (e) {
    /**
     * 代理起不来 → 由调用方**拒绝执行**（fail-closed）。
     * 否则命令会在"以为有域名管控"的情况下裸奔出网。
     */
    return { proxy: null, error: (e as Error).message };
  }
}

/**
 * 在宿主上执行一条命令（未经沙箱）。
 *
 * 与 `PiRuntime.runOnHost` 是**两处不同用途**的宿主执行：
 * 那个给用户 `!` 命令与提权重跑用（有事件/审计），这个给"沙箱不可用时的
 * fail-open 回落"用。不合并：合并会把事件与审计语义带进纯执行层。
 */
function spawnOnHost(
  command: string,
  cwd: string,
  timeoutMs: number,
  onOutput?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<SandboxRunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, CEREBRO_SESSION_DIR: cwd },
      /**
       * ★ detached 是为了**能杀干净**，不是为了脱离管控。
       *
       * `shell: true` 时真正干活的是 shell 的子进程（`sh -c` → npm → node）。
       * 只 `child.kill()` 杀掉的是 sh，它的子进程变孤儿继续跑 —— 实测：
       * `sleep 3` 在 500ms 发起中止后，整个调用仍耗 3010ms 才返回，
       * 因为孤儿还活着并占着管道。
       *
       * detached 让子进程成为进程组组长，于是可以用 `process.kill(-pid)`
       * 一次杀掉整组。实测对比：只杀 shell → 2015ms 才 close；
       * 杀进程组 → 305ms。
       *
       * 注意 detached 本身**不代表失去控制**：只要不 `unref()`，父进程仍然
       * 等它的 close 事件。这里不加 unref。
       */
      detached: true,
    });
    let out = "";
    let killed = false;
    /**
     * 中止与超时分开记。
     *
     * 两者都走 SIGKILL，但结论不同：超时说"跑太久"，中止说"用户叫停"。
     * 混成一个 killed 布尔会让用户在输出里看到"超时"，然后去调 timeoutSec
     * —— 而真实原因是他自己点了停止。
     */
    let aborted = false;
    /**
     * 终止**整个进程组**。
     *
     * `shell: true` 的子孙才是真正干活的进程，杀 sh 不够 —— 实测孤儿会
     * 继续跑满时长（3010ms vs 305ms）。detached 让 child 成为组长，
     * `-pid` 即整组。
     *
     * 组杀失败时退回单杀并把这件事记下来 —— 不静默：那意味着可能有孤儿
     * 进程仍在改文件，调用方需要知道。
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
      killed = true;
      killTree();
    }, timeoutMs);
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
    child.stderr?.on("data", (d) => { out += String(d); onOutput?.(String(d)); });
    child.on("error", (e) => {
      clearTimeout(timer);
      cleanup();
      resolve({ ok: false, output: String(e.message), exitCode: null, sandboxed: false, reason: "spawn-error", durationMs: Date.now() - started, truncated: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      const truncated = out.length > MAX_OUT;
      const body = truncated ? out.slice(0, MAX_OUT) : out;
      if (aborted) {
        resolve({
          ok: false,
          output: `${body}\n\n[命令被用户中止，已强制终止]${killDegraded ? `\n[注意] ${killDegraded}` : ""}`.trim(),
          exitCode: null, sandboxed: false, reason: "aborted",
          durationMs: Date.now() - started, truncated,
        });
        return;
      }
      resolve({
        ok: !killed && code === 0,
        output: body,
        exitCode: code, sandboxed: false,
        durationMs: Date.now() - started, truncated,
      });
    });
  });
}

/**
 * 在容器里执行一条命令。
 *
 * 失败语义（重要）：
 *   · docker 不可用 / 镜像缺失 + failClosed → **拒绝执行**，返回 sandboxed:false
 *   · 同上 + !failClosed → 返回 reason，由调用方回落到宿主执行
 *   · 容器启动失败（如 uid 不存在）→ 如实返回 docker 原始 stderr，不吞
 * 绝不在沙箱不可用时"假装跑过了"。
 */
export async function runInSandbox(
  command: string,
  hostWorkspace: string,
  cfg: SandboxConfig,
  /** 会话是否处于少问/自主档 —— 决定被拒后建议"直接提权"还是"申请附加权限"。 */
  autonomous = false,
  /**
   * 增量输出回调（可选）。
   *
   * ## 为什么是回调而不是返回流
   *
   * 调用方（模型 bash 工具）的契约是 `onData(Buffer)` 逐块收。给一个
   * 回调最贴近，也不必把执行层改造成 AsyncIterable（那要动超时、
   * fail-closed、被拒检测那一整圈）。
   *
   * ## 什么时候才会被调用
   *
   * **只在沙箱确认可用之后**。三条通道都是"先探再用"：探测失败就直接
   * 返回、命令根本没执行。所以回调不会被用来传递"沙箱没起来"的错误 ——
   * 那类结论仍然只走返回值，调用方据此判断 fail-closed。
   *
   * 回调抛异常不会打断命令：它是观感通道，不该能影响执行结果。
   */
  onOutput?: (chunk: string) => void,
  /**
   * 用户中止信号（可选）。
   *
   * ## 为什么必须有
   *
   * 早先调用方（模型 bash 工具）只在命令**跑完之后**检查 `signal.aborted`
   * 然后补一句"[命令被用户中止]" —— 命令照旧跑满超时。用户点了停止，
   * `npm install` 还在后台改 `node_modules`，界面上却已经"停了"。
   * 这是"说停了但没停"，比不提供停止按钮更糟。
   *
   * ## 语义
   *
   * abort → 尽力终止子进程/容器 → 返回 `reason: "aborted"`、`exitCode: null`。
   * `exitCode` 必须是 null 而不是某个数：命令没有正常结束，报任何整数
   * 都会被读成"命令以该码退出"。调用方按惯例把它当失败处理。
   *
   * 终止是**尽力**的：容器用 `docker rm -f`（等它真正销毁），bwrap/seatbelt
   * 用 SIGKILL 到进程组。杀不掉时仍然返回 aborted，并在输出里写明，不假装成功。
   */
  signal?: AbortSignal,
): Promise<SandboxRunResult> {
  const started = Date.now();

  /**
   * ★ 出网代理必须在**分流之前**起。
   *
   * 早先它在 docker 分支内部（分流 return 之后），于是 seatbelt / bwrap
   * 永远走不到 —— 那两种模式下"允许出网"就是直连全网，域名规则一条不生效。
   * 提到这里之后，三条通道共用同一份裁决，新模式只要不绕开这段就不会漏。
   */
  const egressLog: string[] = [];
  const egress = await openEgress(cfg, (line) => egressLog.push(line));
  if (egress.error) {
    return {
      ok: false,
      output: `出网代理启动失败，未执行命令：${egress.error}`,
      exitCode: null, sandboxed: false, reason: "egress-proxy-failed",
      durationMs: Date.now() - started, truncated: false,
    };
  }
  /**
   * 包一层：回调抛异常只吞掉，不影响命令执行。
   *
   * 流式是**观感通道**。渲染层某次回调抛错（比如组件已卸载）不该让
   * 一条正在跑的命令失败 —— 那会把"UI 抖动"变成"命令失败"，
   * 排查起来毫无头绪。这里静默吞，并在第一次失败后停用（避免每次
   * chunk 都抛一次、把日志刷满）。
   */
  let streamAlive = onOutput != null;
  let streamed = false;
  const emit = (chunk: string) => {
    if (!streamAlive || !onOutput) return;
    try {
      onOutput(chunk);
      streamed = true;
    } catch {
      streamAlive = false;
    }
  };
  const streamOf = streamAlive ? emit : undefined;
  /**
   * 收尾：关代理 + 附裁决流水。三种模式都要调，漏一次就泄漏一个监听端口。
   */
  const closeEgress = (r: SandboxRunResult): SandboxRunResult => {
    if (egress.proxy) void egress.proxy.close();
    /**
     * 统一在这里打标，而不是让三条通道各自设置 —— 各设会让"某条通道忘了
     * set"变成一个静默缺陷：调用方以为已推送，就不再补完整输出，
     * 模型拿到空输出。
     */
    r.streamed = streamed;
    if (egressLog.length > 0) {
      r.egress = egressLog;
      // 输出里附裁决流水，让"为什么这个域名不通"有据可查
      r.output = `${r.output}\n\n[出网裁决] ${egressLog.join("；")}`.trim();
    }
    return r;
  };

  /**
   * ★ seatbelt 模式在这里分发出去。
   *
   * 为什么不改 `pi-runtime.ts` 的调用点：那个文件是多会话共享的，
   * 动它会卷入别人的未提交改动。而 mode 本来就是配置项，
   * 在入口处按 mode 分流是更自然的边界 —— 调用方无需知道有几种实现。
   *
   * 动态 import：seatbelt 只在 macOS + 该模式启用时才需要，
   * 静态 import 会让 Linux/Windows 的打包也带上这份代码。
   */
  if (cfg.mode === "seatbelt" && process.env.CEREBRO_SESSION_HOST === "1") {
    const { hostSeatbeltAvailable, requestHostSeatbelt } = await import("../host-seatbelt.js");
    if (!hostSeatbeltAvailable()) {
      return {
        ok: false,
        output: "seatbelt 回程未接通，命令未执行。宿主进程不能自己套沙箱。",
        exitCode: null,
        sandboxed: false,
        reason: "seatbelt-bridge-missing",
        durationMs: Date.now() - started,
        truncated: false,
      };
    }
    return await requestHostSeatbelt(command, hostWorkspace, cfg) as SandboxRunResult;
  }

  if (cfg.mode === "seatbelt") {
    const { runInSeatbelt } = await import("./seatbelt-exec.js");
    /** 与宿主共享网络栈 → 代理地址就是 127.0.0.1。 */
    return closeEgress(
      await runInSeatbelt(command, hostWorkspace, cfg, [], autonomous, egress.url, streamOf, signal),
    );
  }  /**
   * Linux：bwrap 通道。动态 import 的理由同上（非 Linux 不应把这份代码拉进打包）。
   */
  if (cfg.mode === "bwrap") {
    const { runInBwrap } = await import("./linux-sandbox.js");
    return closeEgress(
      await runInBwrap(command, hostWorkspace, cfg, autonomous, egress.url, streamOf, signal),
    );
  }

  if (!hostWorkspace || !fs.existsSync(hostWorkspace)) {
    return {
      ok: false, output: `会话工作区不存在：${hostWorkspace || "(空)"}`,
      exitCode: null, sandboxed: false, reason: "no-workspace",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  /**
   * ★ mode=off：用户显式选了"宿主"，直接在这里执行并返回。
   *
   * ## 补的是一个真实缺陷
   *
   * 早先这里没有 off 分支，代码会一路走到 docker 那条路：先
   * `probeDocker()`，没装 docker 就返回 **"Docker 不可用，未执行命令"**。
   * 于是用户明明选了"宿主"，却被告知 Docker 不可用 —— 命令根本没跑，
   * 而界面上写的是"未启用沙箱、命令直接在宿主执行"。
   *
   * 两处说法互相矛盾，是最难排查的一类：结论正确（没跑），理由完全错。
   *
   * 这里复用 `spawnOnHost`（与 fail-open 回落同一个实现），保持
   * 超时/截断语义一致；`sandboxed: false` 让调用方知道没有隔离。
   */
  if (cfg.mode === "off") {
    return closeEgress(
      await spawnOnHost(command, hostWorkspace, Math.max(1, cfg.timeoutSec) * 1000, streamOf, signal),
    );
  }

  const probe = probeDocker();
  if (!probe.ok) {
    return {
      ok: false,
      output: `Docker 不可用，未执行命令：${probe.error ?? "未知原因"}`,
      exitCode: null, sandboxed: false, reason: "docker-unavailable",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  /**
   * ★ 镜像预检：缺镜像时**绝不能直接 run**。
   *
   * `docker run <缺失镜像>` 会先尝试 pull，而 pull 的时长不可控
   * （网络差时几分钟，实测直接把调用进程拖到被 SIGTERM）。
   * 这里提前判掉，把"缺镜像"变成一条明确、立即的结论。
   */
  if (!probeImage(cfg.image)) {
    return {
      ok: false,
      output:
        `沙箱镜像 ${cfg.image} 不在本地，未执行命令。\n` +
        `请先拉取：docker pull ${cfg.image}（或在设置里换成已有镜像）。`,
      exitCode: null, sandboxed: false, reason: "image-missing",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  /**
   * 进程策略：在容器起来之前校验。
   *
   * 放在这里而不是事后检查 —— 一旦"具备不该有的能力"的环境跑起来，
   * 第一秒钟就可能已经用它干了事。宁可拒绝启动。
   */
  const proc = checkProcessPolicy(cfg.image, cfg.process ?? { enabled: false, allowed: [], denied: [] });
  if (!proc.ok) {
    return {
      ok: false,
      output: proc.reason ?? "进程策略拒绝执行",
      exitCode: null, sandboxed: false, reason: "process-policy",
      durationMs: Date.now() - started, truncated: false,
    };
  }

  const name = `cortex-sbx-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const timeoutMs = Math.max(1, cfg.timeoutSec) * 1000;

  /**
   * 出网代理已在分流前统一起好（见 openEgress）。这里只负责把
   * **容器视角**的地址交给 docker：容器内的 127.0.0.1 是它自己，
   * 必须换成 host.docker.internal 才能打到宿主上的代理。
   */
  const proxyUrl = egress.proxy
    ? `http://host.docker.internal:${egress.proxy.port}`
    : undefined;
  const args = buildDockerArgs(command, hostWorkspace, cfg, name, proxyUrl);
  /** 挂载降级要能被调用方看见（否则用户以为设了只读其实没生效）。 */
  const mountInfo = buildMountArgs(cfg.mounts ?? [], os.homedir());

  /**
   * 收尾：先关代理（避免端口与 socket 泄漏），再补降级说明，
   * 最后把裁决流水接上（closeEgress 负责那一段）。
   */
  const finish = (r: SandboxRunResult): SandboxRunResult => {
    const notes = [...(mountInfo.degraded ?? []), ...proc.warnings];
    if (notes.length > 0) {
      r.degraded = notes;
      r.output = `${r.output}\n\n[策略说明] ${notes.join("；")}`.trim();
    }
    return closeEgress(r);
  };

  return new Promise<SandboxRunResult>((resolve) => {
    let settled = false;
    const done = (r: SandboxRunResult) => {
      if (settled) return;
      settled = true;
      resolve(finish(r));
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      done({
        ok: false, output: `启动 docker 失败：${(e as Error).message}`,
        exitCode: null, sandboxed: false, reason: "spawn-failed",
        durationMs: Date.now() - started, truncated: false,
      });
      return;
    }

    let out = "";
    let err = "";
    /**
     * 超时处理：**必须先确认容器已消失**再 resolve。
     *
     * 早前直接 `spawn("docker","kill").unref()` 就 resolve —— 容器还在
     * 退出过程中，调用方立刻 `docker ps` 会看到残留（verify-sandbox
     * 实测抓到）。残留容器占住 workspace 目录，下一次执行可能被旧进程
     * 写坏文件，也违反"每轮清理干净"的约定。
     *
     * 这里用 `docker rm -f`（比 kill 更彻底：kill 只是发信号，
     * rm -f 会等它真正销毁），等 rm 的 close 事件再给结论。
     */
    let timingOut = false;
    /** 用户中止。与 timingOut 分开记，因为结论不同（超时 vs 用户叫停）。 */
    let aborted = false;
    /**
     * 销毁容器并给结论。超时和用户中止**共用这一份**实现。
     *
     * 抽出来而不是各写一份，原因和别处一样：两份迟早漂移，而"漂移"在这里
     * 意味着某条路径忘了 `docker rm -f` —— 容器残留会占住 workspace，
     * 下次执行被旧进程写坏文件。超时那条早就修过这个坑，中止这条不能重犯。
     */
    const destroyAndFinish = (body: string, why: "timeout" | "aborted") => {
      if (why === "aborted") aborted = true;
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      const note = why === "aborted"
        ? "[命令被用户中止，容器已强制销毁]"
        : `[沙箱超时（${cfg.timeoutSec}s），容器已强制销毁]`;
      const finish = (b: string) => {
        const truncated = b.length > MAX_OUT;
        done({
          ok: false,
          output: `${truncated ? b.slice(0, MAX_OUT) : b}\n\n${note}`.trim(),
          exitCode: null, sandboxed: true, reason: why,
          durationMs: Date.now() - started, truncated,
        });
      };
      try {
        const k = spawn("docker", ["rm", "-f", name], { stdio: "ignore" });
        k.on("close", () => finish(body));
        k.on("error", () => finish(body));
        // 双保险：rm 自身挂住也不让调用方无限等
        const guard = setTimeout(() => finish(body), 5000);
        guard.unref?.();
      } catch {
        finish(body);
      }
    };

    const timer = setTimeout(() => {
      timingOut = true;
      destroyAndFinish(out + err, "timeout");
    }, timeoutMs);

    /**
     * 用户中止 → 与超时同一条销毁路径，只是结论不同。
     *
     * 为什么不能只 `child.kill()`：子进程是 `docker run` 客户端，杀掉它
     * **不等于**容器消失（容器由 daemon 持有）。必须 `docker rm -f`。
     */
    const onAbort = () => {
      if (timingOut) return;
      destroyAndFinish(out + err, "aborted");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    /** 已经 aborted 的信号不会补发事件，这里补一次检查。 */
    if (signal?.aborted) onAbort();

    child.stdout?.on("data", (d) => { out += String(d); emit(String(d)); });
    child.stderr?.on("data", (d) => { err += String(d); emit(String(d)); });
    child.on("error", (e) => {
      clearTimeout(timer);
      done({
        ok: false, output: `docker 进程错误：${e.message}`,
        exitCode: null, sandboxed: false, reason: "spawn-error",
        durationMs: Date.now() - started, truncated: false,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      /**
       * 超时/中止流程自己给结论，这里只负责收集输出，不再重复 resolve。
       *
       * `aborted` 也必须判：中止后我们杀掉了 docker 客户端，close 事件
       * 会比 `docker rm -f` 先到 —— 不拦就会被当成"命令正常结束（exitCode
       * 可能是 137）"，于是 aborted 结论被一个错误的退出码盖掉。
       */
      if (timingOut || aborted) return;
      const all = out + err;
      const truncated = all.length > MAX_OUT;
      const body = truncated ? all.slice(0, MAX_OUT) : all;
      /**
       * docker 自身错误 = **沙箱根本没起来**，不算"用户的命令失败了"。
       * 这类必须标 sandboxed:false，否则 fail-closed 失效（调用方以为
       * 命令已在隔离环境里跑过了）。实测报错形态（2026-10-25）：
       *   · `Unable to find image '...' locally`     镜像缺失
       *   · `docker: Error response from daemon: ...`  daemon 侧拒绝
       *   · `Cannot connect to the Docker daemon`     daemon 没起
       *   · `unable to find user 1000:1000`           --user 不存在
       * 早先正则只认 `^docker: ` 前缀，漏了镜像缺失那条 —— 于是
       * "镜像不存在"被报成 sandboxed:true，verify-sandbox 实测抓到。
       */
      const infraFail = code !== 0 && isInfraError(body);

      /**
       * ★ 被拒检测（与 seatbelt 同一条判据，见 cerebro/denial.ts）。
       *
       * 容器里被拒的形态与宿主机不同 —— 内核给的是
       * `Read-only file system`（只读 rootfs）或 `Permission denied`
       * （cap-drop / 非挂载路径），断网则是 `getaddrinfo` / `EAI_AGAIN`。
       * 这些对模型同样"看起来像普通报错"，不翻译它就会反复换写法重试。
       *
       * infraFail 时不判：容器压根没起来，谈不上"被策略拒绝"。
       */
      const policyView = {
        mode: "docker" as const,
        allowNetwork: cfg.allowNetwork === true,
        autonomous,
      };
      const decision = infraFail
        ? null
        : classifyDenial(body, code, policyView);

      done({
        ok: !infraFail && code === 0,
        output: decision ? applyDenialRewrite(body, decision) : body,
        exitCode: code,
        sandboxed: !infraFail,
        reason: infraFail ? "docker-error" : undefined,
        durationMs: Date.now() - started,
        truncated,
        denial: decision?.denied ? decision : undefined,
      });
    });
  });
}

/**
 * 生成一段人类可读的隔离事实描述（写进审计/界面，不猜不断言）。
 */
export function describeIsolation(cfg: SandboxConfig): string {
  if (cfg.mode === "off") return "未启用：命令直接在宿主执行（路径守卫/规则/审批仍生效）";
  const net = cfg.allowNetwork ? "网络：允许" : "网络：断";
  /**
   * ★ 按模式分支，不能共用一段文案。
   *
   * 早先这里没有分支，任何非 off 的模式都显示"内核级隔离（Docker）" ——
   * Linux 用户明明选了 bwrap，界面却写着 Docker。这不只是文案错：用户会
   * 按"我以为在用 Docker"去排查问题（查 `docker ps`、查镜像），永远查不到。
   *
   * 每种模式的隔离机制本来就不同，文案必须各自说清它**实际**做到了什么。
   */
  if (cfg.mode === "bwrap") {
    return [
      "命名空间隔离（bubblewrap）",
      net === "网络：允许" ? net : "网络：断（--unshare-net）",
      "rootfs 只读",
      "PID/IPC/UTS/用户 命名空间独立",
      "私有 /dev 与 /tmp",
      "不支持可写不可删 · 不支持进程白名单 · **不支持资源上限**",
    ].join(" · ");
  }
  if (cfg.mode === "seatbelt") {
    return [
      "进程内沙盒（macOS seatbelt）",
      net === "网络：允许" ? net : "网络：断（deny network*）",
      "读全开 + 敏感路径精确 deny",
      "仅工作区可写",
      "禁止程序走内核 exec 拦截",
    ].join(" · ");
  }
  return [
    "内核级隔离（Docker）",
    net === "网络：允许" ? net : "网络：断（--network none）",
    "rootfs 只读",
    "cap-drop ALL",
    `会话目录挂载为唯一可写路径 ${SANDBOX_WORKDIR}`,
    `资源上限 ${cfg.memoryMB}MB / ${cfg.cpus} CPU / ${cfg.pidsLimit} pids`,
  ].join(" · ");
}
