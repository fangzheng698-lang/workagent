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

import type { SecurityRule } from "./security-center.js";

/** 沙箱执行模式。 */
export type SandboxMode =
  /** 关闭：命令直接在宿主执行（与旧行为一致，路径/规则/审批仍然生效）。 */
  | "off"
  /** Docker 容器执行：内核级隔离。不可用时按 failClosed 决定拒绝还是回落。 */
  | "docker";

/** 域名级出网策略。 */
export interface EgressPolicy {
  /** 是否启用域名级出网裁决。关掉时容器出网不受域名管控。 */
  enabled: boolean;
  /** 未命中任何规则时的默认姿态。deny = 不在名单里就不通（fail-closed）。 */
  default: "deny" | "allow";
  /** 允许/拒绝的域名条目（复用安全中心的网络规则表，action 用 allow/deny）。 */
  rules: SecurityRule[];
}

export const DEFAULT_EGRESS_POLICY: EgressPolicy = { enabled: false, default: "deny", rules: [] };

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
  mode: "off",
  image: "node:22-alpine",
  shell: "sh",
  allowNetwork: false,
  egress: structuredClone(DEFAULT_EGRESS_POLICY),
  memoryMB: 1024,
  cpus: 2,
  pidsLimit: 256,
  timeoutSec: 120,
  failClosed: true,
};

/** 容器内的工作目录（与会话目录挂载点一致）。 */
export const SANDBOX_WORKDIR = "/ws";
