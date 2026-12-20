/**
 * 沙箱的策略**类型与常量**（叶子模块，不 import 任何本项目模块）。
 *
 * ## 为什么单独一个文件
 *
 * 这些类型被三处引用：
 *   · security-center.ts（SecurityConfig.sandbox 字段）
 *   · sandbox-exec.ts（执行层）
 *   · egress-proxy.ts（出网策略）
 * 且 egress-proxy 要用 security-center 的 matchNetworkRule ——
 * 如果类型定义放在 sandbox-exec.ts，就形成环：
 *   security-center → sandbox-exec → egress-proxy → security-center
 * 实测直接炸 `Cannot access 'DEFAULT_EGRESS_POLICY' before initialization`
 * （ESM 循环依赖下常量还没初始化就被读）。
 *
 * 解法是把**最稳定的部分（类型 + 常量）下沉成叶子**，环自然消失：
 *   egress-proxy → security-center → sandbox-policy（叶子）
 */

import type { EgressRoute, SecurityRule } from "./security-center.js";

/** 沙箱执行模式。 */
export type SandboxMode =
  /** 关闭：命令直接在宿主执行（与旧行为一致，路径/规则/审批仍然生效）。 */
  | "off"
  /** Docker 容器执行：内核级隔离。不可用时按 failClosed 决定拒绝还是回落。 */
  | "docker"
  /**
   * macOS seatbelt 执行：宿主进程内加沙盒，粒度 finer（per-op 文件、
   * 进程 exec、网络兜底都能管）。对齐 WorkBuddy 的做法。
   *
   * 与 docker 的取舍：
   *   · seatbelt 语义更准（可写不可删、进程拦截、断裸 socket）
   *   · docker 隔离更强（独立进程空间/文件系统/资源上限）
   * 两者不是替代关系，用户按场景选。
   */
  | "seatbelt"
  /**
   * Linux bubblewrap 执行：命名空间级隔离（PID/IPC/UTS/网络 + 只读 rootfs）。
   *
   * 与 docker 的取舍：bwrap 零 daemon、一次 exec 就起（~10ms），适合"每敲
   * 一条命令"；docker 启动 ~1s 且要求镜像。但 bwrap **必须预装**，且
   * 做不到"可写不可删"与进程白名单拦截（见 linux-sandbox.ts 文件头）。
   *
   * 不可用时同样 fail-closed —— 绝不回落宿主。
   */
  | "bwrap";

/** 域名级出网策略。 */
export interface EgressPolicy {
  /**
   * 域名单级出网裁决总开关。
   *
   * ⚠️ 它**不**决定"要不要解密"。解密与否由规则上的 `route` 逐条决定
   * （见 SecurityRule.route）。这个开关只管"启不启用域名裁决这一层"：
   * 关掉时容器出网全通且无域名管控（`--network` 仍然生效）。
   */
  enabled: boolean;
  /** 未命中任何规则时的默认姿态。deny = 不在名单里就不通（fail-closed）。 */
  default: "deny" | "allow";
  /**
   * 未命中任何规则时的默认**路由**。
   *
   * 缺省 `tunnel`：默认姿态下只做域名裁决，不解密 —— 解密必须是被
   * 某条规则显式要求的，不能靠"没配置"就悄悄发生。
   */
  defaultRoute?: EgressRoute;
  /** 允许/拒绝的域名条目（复用安全中心的网络规则表，action 用 allow/deny）。 */
  rules: SecurityRule[];
}

export const DEFAULT_EGRESS_POLICY: EgressPolicy = {
  enabled: false,
  default: "deny",
  defaultRoute: "tunnel",
  rules: [],
};

/**
 * 挂载授权 —— 对齐 WorkBuddy `tsbx_rules.json` 的 per-op 语义。
 *
 * WorkBuddy 每条文件规则长这样：
 *   `"action": "read=deny|write=deny|delete=deny"`
 * 即**读、写、删三个操作分别授权**。
 *
 * ## Docker 能表达多少
 *
 * 实测（2026-10-26）：
 *   · 不挂载            → 读否/写否/删否         （最严，路径根本不存在）
 *   · `-v p:/p:ro`      → 读是/写否/删否         （内核 EROFS 拒绝）
 *   · `-v p:/p:rw`      → 读是/写是/删是
 *
 * 因此「可读不可写」天然支持（ro），「可读可写可删」也支持（rw）；
 * 而「可写不可删」在 mount 层面**表达不出来** —— 写与删同属目录项变更，
 * 同一挂载点必然同时允许或同时禁止。这种组合如实降级成 ro，并在
 * `degraded` 里回报真实生效的语义，绝不假装满足。
 *
 * 另一条路是容器内文件 broker（每个 syscall 过一层），代价是所有 IO
 * 都变慢，且需要 ptrace/seccomp 级别的实现 —— 超出本次范围。
 */
export interface MountRule {
  /** 宿主绝对路径。支持 `~` 前缀（运行时展开）。 */
  path: string;
  /** 容器内挂载点；留空按 `/mnt/<序号>` 生成。 */
  target?: string;
  read: boolean;
  write: boolean;
  delete: boolean;
  note?: string;
}

/**
 * 进程策略 —— 与 WorkBuddy `white_process` 的对应关系，以及为什么不同。
 *
 * ## WorkBuddy 怎么做
 *
 * `white_process` 列 8 个浏览器可执行文件，靠 native 层（Darwin 上应是
 * EndpointSecurity / 签名校验一类设施）在 exec 时裁决。
 *
 * ## 容器里做不到同一件事（实测结论）
 *
 * 我试过三条路，全部失败或不可靠：
 *   1. **wrapper 检查首词**：`cmd="echo hi; curl evil.test"` 首词是
 *      `echo`（在白名单内），后面的 curl 直接混过去 —— 复合命令绕过。
 *      改成解析整条命令又会被引号、变量、`$(...)`、`eval` 玩坏。
 *   2. **seccomp 过滤 execve**：SCMP_CMP 只能比较 syscall 参数的**数值**，
 *      无法比较指针指向的字符串，所以 filter 不了"执行哪个程序"。
 *   3. **noexec 挂载**：只作用于挂载点，管不到 rootfs 里的 /bin/sh。
 *
 * ## 所以这里只做能真正强制的部分
 *
 * 容器里"不装即不可用"是内核级事实：镜像里没有 curl，就没有任何办法
 * 发起 curl。因此进程策略做成**可用性声明 + 校验**：
 *   · `allowed`：声明这个会话预期要用的程序
 *   · 执行前用 `command -v` 实测哪些**不在**镜像里，如实告知
 *   · `denied`：声明"不该出现"的程序；若镜像里真有，**拒绝执行并说明**
 *     —— 这一条是能强制的（不是拦调用，是拒绝在一个具备该能力的
 *     环境里跑），语义清楚、不夸大。
 *
 * 归根结底：这是**环境裁剪**，不是**调用拦截**。界面和文档都不能写成
 * "已禁止运行 xxx"，那会是假的。
 */
export interface ProcessPolicy {
  /** 是否启用进程策略。 */
  enabled: boolean;
  /** 预期要用的程序（缺失时告警，不阻断）。 */
  allowed: string[];
  /** 不应出现在镜像里的程序（存在则拒绝执行 —— 环境裁剪，可强制）。 */
  denied: string[];
}

export const DEFAULT_PROCESS_POLICY: ProcessPolicy = { enabled: false, allowed: [], denied: [] };

export interface SandboxConfig {
  mode: SandboxMode;
  /** 容器镜像（需自带 shell；node:22-alpine 有 node/npm/sh，无 bash/git）。 */
  image: string;
  /** 容器内壳：镜像无 bash 时必须用 sh。 */
  shell: "sh" | "bash";
  /** 是否给容器网络。默认 false = --network none。 */
  allowNetwork: boolean;
  /**
   * 出网域名策略。
   *
   * 只有 allowNetwork=true 时才生效：网络断开时不需要域名裁决。
   * 默认 default:"deny" —— 开了网也不等于把整个互联网交给它。
   */
  egress: EgressPolicy;
  /**
   * 额外的只读/只写挂载（会话目录之外）。
   *
   * 会话目录恒为 rw（工作区）；这里用于把依赖缓存、文档库之类
   * **按最小权限**挂进来：给读就不给写，给写就不顺带给删。
   */
  mounts: MountRule[];
  /** 进程策略（环境裁剪，见 ProcessPolicy 注释里的边界说明）。 */
  process: ProcessPolicy;
  /** 内存上限（MB）。 */
  memoryMB: number;
  /** CPU 上限（核数，可为小数）。 */
  cpus: number;
  /** 进程数上限（防 fork 炸弹）。 */
  pidsLimit: number;
  /** 单次命令超时（秒）。 */
  timeoutSec: number;
  /**
   * 沙箱不可用时的行为。
   *
   * true  = 拒绝执行（fail-closed，默认）——"以为有隔离其实没有"是最坏的安全态
   * false = 回落宿主执行并**明确告知**（fail-open，只适合用户主动选择）
   */
  failClosed: boolean;
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  /**
   * 默认沙箱档（2026-12-20，对齐 WorkBuddy 的"开箱即隔离"）。
   *
   * 曾经默认 "off" —— 结果是沙箱实现齐全（docker/seatbelt/bwrap 三通道
   * 2658 行）但没人开，模型 bash 一律宿主裸跑，用户体感"没有沙箱"。
   * WorkBuddy 的执行路由是 sandbox-enabled 即默认进沙箱
   * （route:"sandbox"），隔离是出厂状态而不是可选项。
   *
   * macOS 默认 seatbelt：进程内 apply（~44ms）+ per-op 文件粒度，
   * 从 GUI 主进程 spawn 实测稳定可用（native cortex-seatbelt 走
   * sandbox_init，与 WorkBuddy sandbox-center 同一条路）。
   *
   * 其他平台保持 off：Linux 的 bwrap 要预装（没装就是零隔离，默认值
   * 不能指向一个大概率不存在的东西）；docker 要 daemon + 镜像 + ~1s
   * 启动，每条命令都走它太重。用户显式选择时设置页会给出探测结果。
   *
   * 兼容性：用户显式存过 mode 的（含旧版默认快照 off）按存的算 ——
   * normalizeSandboxMode 只认白名单，显式 off 被尊重。新装用户
   * （sandbox 字段缺省）拿到本默认。
   */
  mode: process.platform === "darwin" ? "seatbelt" : "off",
  image: "node:22-alpine",
  shell: "sh",
  allowNetwork: false,
  egress: structuredClone(DEFAULT_EGRESS_POLICY),
  mounts: [],
  process: structuredClone(DEFAULT_PROCESS_POLICY),
  memoryMB: 1024,
  cpus: 2,
  pidsLimit: 256,
  timeoutSec: 120,
  failClosed: true,
};

/** 容器内的工作目录（与会话目录挂载点一致）。 */
export const SANDBOX_WORKDIR = "/ws";
