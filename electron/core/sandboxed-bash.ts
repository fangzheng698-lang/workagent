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
import { resolveBashTimeoutSec, toolTimeoutNotice } from "./bash-timeout.js";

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
 * SDK 用 `onData(Buffer)` 逐块收。沙箱执行层现在支持增量回调
 * （`runInSandbox` 的 `onOutput`），所以**边跑边推**：命令还在跑时
 * 输出就已经到界面上了，不必等结束。
 *
 * 唯一需要留意的是：执行层会在**沙箱确认可用之后**才开始回调。
 * 若沙箱没起来，命令根本没跑，结论只走返回值 —— 这保证了流式
 * 不会误传"沙箱失败"的信息，fail-closed 语义不受影响。
 */
export function createSandboxedBashOperations(deps: SandboxedBashDeps): BashOperations {
  return {
    async exec(command, cwd, options) {
      const cfg = deps.sandboxConfig();

      /**
       * ★ 超时策略（bash-timeout.ts，借鉴 DSH timeout-policy）：
       *
       * Pi 的 bash schema 向模型承诺了 `timeout` 参数，但此前这条链
       * 把它**丢掉了**——模型自报 600s 不生效，实际永远跑
       * cfg.timeoutSec（120s）。承诺不生效比没有承诺更糟：模型的
       * 重试策略建立在假参数上。
       *
       * 现在用 resolveBashTimeoutSec 统一裁决：模型自报生效（钳到
       * [1, min(3600, 配置上限)]），未自报用默认 120s，配置上限永不
       * 被模型突破（超时是治理参数，模型只能在范围内调宽）。
       */
      const effectiveTimeoutSec = resolveBashTimeoutSec(
        options.timeout,
        cfg.timeoutSec,
      );
      const timeoutSource: "model" | "config" | "default" =
        typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0
          ? "model"
          : "config";
      const effectiveCfg: SandboxConfig = { ...cfg, timeoutSec: effectiveTimeoutSec };

      /**
       * 流式只在此处桥接：执行层的 `onOutput(string)` → SDK 的
       * `onData(Buffer)`。不在这里做去重或缓冲 —— 那会引入"界面显示
       * 与最终结果不一致"的可能，而最终结果以返回的 output 为准。
       *
       * 回调抛异常已由执行层吞掉（见 runInSandbox 里的 emit 包装），
       * 所以这里不需要再包 try/catch。
       */
      const r = await runInSandbox(
        command,
        cwd || deps.workspace(),
        effectiveCfg,
        deps.isAutonomous(),
        (chunk) => options.onData(Buffer.from(chunk, "utf8")),
        /**
         * ★ signal 真正下传到执行层。
         *
         * 早先这里只在下游跑完之后检查 `signal.aborted`，然后补一句
         * "[命令被用户中止]" —— 命令照旧跑满 timeoutSec。用户点了停止，
         * `npm install` 仍在后台改 node_modules，而界面上已经"停了"。
         *
         * 那种写法比没有停止按钮更糟：它让人以为已经停了。
         */
        options.signal,
      );

      /**
       * 超时结构化提示（TOOL_TIMEOUT）：exitCode=null 且执行层报超时
       * 时，给模型一段可路由的错误文本（知道跑了多久、该减负还是提
       * 上限）。沙箱层原有的"[沙箱超时（Ns）]"文本保留 —— 这里追加
       * 的是机器可路由的结构化行，不是重复。
       */
      const timedOut = r.exitCode === null && /超时/.test(r.output ?? "");
      if (timedOut) {
        const notice = toolTimeoutNotice(effectiveTimeoutSec, timeoutSource);
        options.onData(Buffer.from(`\n${notice}\n`, "utf8"));
        if (!r.streamed && r.output) {
          options.onData(Buffer.from(`${r.output}\n${notice}\n`, "utf8"));
          return { exitCode: r.exitCode ?? 1 };
        }
      }

      /**
       * 中止/超时都已由执行层处理并写进 output（含"[命令被用户中止…]"）。
       * 这里不再补提示 —— 重复一句会让输出里出现两条中止信息，
       * 看起来像中止了两次。
       */

      /**
       * 兜底推送：`onOutput` 没被调用过（例如走了不支持流式的路径，
       * 或沙箱在启动阶段就失败），这里补一次完整输出。
       *
       * 为什么需要：不补的话，一旦某条通道忘了接 `onOutput`，模型那边
       * 看到的是**空输出 + 失败退出码** —— 完全查不出发生了什么。
       * 补一次最多让内容重复，而重复能被模型容忍，丢失不能。
       * 用长度比较判断，避免正常流式时重复推送。
       */
      if (!r.streamed && r.output) options.onData(Buffer.from(r.output, "utf8"));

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
