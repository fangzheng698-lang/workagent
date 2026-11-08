/**
 * 模型 bash 工具的沙箱接线 —— 把 SDK 的内建 bash 换成走沙箱的版本。
 *
 * ## 这个文件补的是一个**长期存在的隔离漏洞**
 *
 * Pi SDK 的 `bash` 工具用 `createLocalBashOperations()` 直接在**宿主**执行。
 * Cortex 的沙箱只接在 `runShell`（输入框 `!` 命令）上，而模型自己调
 * `bash` 工具走的是 SDK 内建路径 —— 也就是说：
 *
 *   · 用户敲 `!npm install`  → 隔离运行
 *   · 模型调 bash 工具跑同一条 → **裸跑在宿主**
 *
 * 前者反而是"用户本人知情"的那条，后者才是需要约束的。这个洞一直存在，
 * 只是沙箱接通之前没人注意（因为两边都没隔离，看不出差别）。
 *
 * ## 为什么能覆盖
 *
 * SDK 的 `_refreshToolRegistry` 里：
 *
 *     definitionRegistry = new Map(内建工具)
 *     for (const tool of allCustomTools) definitionRegistry.set(name, ...)
 *
 * 自定义工具在内建之后 `set`，**同名覆盖**。所以在 `customTools` 里放一个
 * 同名的 `bash`，模型看到的那个 bash 就是我们的实现。
 *
 * ## 为什么用 createBashTool 而不是自己写工具
 *
 * 让 SDK 保留它自己的 schema、渲染器、截断逻辑（2k 行 / 50KB）、
 * 输出落盘与 `promptSnippet`。我们只替换**执行**那一层
 * （`operations.exec`），其余完全不变 —— 这样工具行为与内建版逐字节一致，
 * 只有"命令在哪里跑"不同。
 */

import { createBashTool, type BashOperations } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SandboxConfig } from "./sandbox-policy.js";
import { runInSandbox } from "./sandbox-exec.js";

/** 执行上下文：沙箱配置怎么来、当前是不是自主档。 */
export interface SandboxedBashDeps {
  /** 取当前会话的沙箱配置（每次执行时读，用户改设置立刻生效）。 */
  sandboxConfig: () => SandboxConfig;
  /** 当前是否少问/自主档（决定被拒后的建议姿态）。 */
  isAutonomous: () => boolean;
  /** 会话工作区（沙箱只允许写它）。 */
  workspace: () => string;
}

/**
 * 构造走沙箱的 BashOperations。
 *
 * ## 与 runInSandbox 的契约对齐
 *
 * `exec` 要返回 `{ exitCode }`，且约定"被信号杀掉报 128 + 信号号"、
 * `null` 视为失败。我们的 `SandboxRunResult.exitCode` 已经是这个语义
 * （超时给 null、正常给真实码），直接透传。
 *
 * ## 输出怎么给
 *
 * SDK 通过 `onData(Buffer)` 流式收。我们一次拿到完整输出再喂进去即可 ——
 * 沙箱执行层本身是"跑完再返回"，没有流式通道。这不影响正确性（模型拿到
 * 的是完整输出），只影响"边跑边显示"的观感。真要流式得改执行层，
 * 不在这次范围内，且不能为了观感牺牲"先探再用"的 fail-closed 语义。
 */
export function createSandboxedBashOperations(deps: SandboxedBashDeps): BashOperations {
  return {
    async exec(command, cwd, options) {
      const cfg = deps.sandboxConfig();

      /**
       * 沙箱关闭时（mode=off）仍走同一条路 —— `runInSandbox` 内部会
       * 直接落回宿主。这样只有一处执行入口，不必在两边各写一份
       * 超时/截断逻辑（两份迟早漂移，而"漂移"在隔离层意味着某些约束
       * 在某些路径上悄悄失效）。
       */
      const r = await runInSandbox(command, cwd || deps.workspace(), cfg, deps.isAutonomous());

      /**
       * 中止信号：沙箱执行层不支持中途 abort（它是 Promise 包裹的
       * spawn）。这里在**事后**检查一次并如实反映——用户点了停止，
       * 至少不能让模型以为命令跑完了。
       */
      if (options.signal?.aborted) {
        options.onData(Buffer.from(`\n[命令被用户中止]\n`, "utf8"));
      }

      if (r.output) options.onData(Buffer.from(r.output, "utf8"));

      /**
       * `exitCode` 为 null（超时 / 沙箱没起来）时按 SDK 约定报失败。
       * 不能返回 0 —— 那会让模型以为命令成功，是"沙箱失效却报告成功"
       * 的同一种错误。
       */
      return { exitCode: r.exitCode ?? 1 };
    },
  };
}

/**
 * 造一个走沙箱的 bash 工具定义，用来覆盖 SDK 内建的那个。
 *
 * @returns 与内建 bash 同名同 schema 的工具，只有执行层被替换
 */
export function createSandboxedBashTool(deps: SandboxedBashDeps): ToolDefinition {
  const tool = createBashTool(deps.workspace(), {
    operations: createSandboxedBashOperations(deps),
  });
  /**
   * 返回的是带渲染器的 Tool 对象；`customTools` 接受 ToolDefinition，
   * 结构上是兼容的（多出的 renderCall/renderResult 是可选增强）。
   */
  return tool as unknown as ToolDefinition;
}
