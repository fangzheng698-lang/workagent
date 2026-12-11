/**
 * codemode 并发槽位的**单一真相**。
 *
 * ## 为什么独立成文件
 *
 * 槽位数此前是 session-spawn.ts 里的一行魔法表达式。问题不是写错，是
 * **散**：想调只敢改一处、想解释说不清"现在到底是几个"、门禁只能抄
 * 一份逻辑（抄的那份迟早漂移）。纯函数 + 单测钉死后：
 *   · session-spawn 用它决定宿主进程的环境变量；
 *   · 系统提示用它告诉模型"并行脚本可以开几个"；
 *   · 门禁直接测它 —— 三处永远同一个数。
 *
 * ## SDK 侧语义（pi-coding-agent execute.js）
 *
 *   · `PI_CODEMODE_MAX_WORKERS` 每次脚本调用时读取，正整数即生效 ——
 *     宿主进程的环境变量就是配置通道；
 *   · 未设置时 SDK 默认 2（对多会话宿主太紧，这是 Cortex 放开的理由）；
 *   · 槽位满时脚本按到达顺序排队，等 60s（SDK 常量）后失败。
 */

/** 宿主进程的 codemode worker 槽位数。 */
export function codemodeWorkerSlots(
  /** 机器核数（调用方传 os.cpus()?.length；测试注入）。 */
  cpus?: number,
  /** 环境变量取值（测试注入；生产读 process.env）。 */
  envWorkers?: string,
): number {
  const value = Number(envWorkers);
  if (Number.isInteger(value) && value > 0) return value;
  /* 核数自适应：至少 8（并行会话不该被 2 卡住），至多 32（worker 是
     QuickJS wasm 进程，32 个还没把机器压垮但收益已平）。 */
  return Math.max(8, Math.min(32, cpus ?? 8));
}

/** 当前进程环境应使用的槽位数（生产入口）。 */
export function codemodeWorkerSlotsFromEnv(cpus?: number): number {
  return codemodeWorkerSlots(cpus, process.env.PI_CODEMODE_MAX_WORKERS);
}
