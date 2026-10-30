/**
 * delegate_task 工具 —— 统一委派给外部 agent CLI（claude-code / codex）。
 *
 * 设计对齐 deepseek-harness 的 subagent seam：模型只见这一个工具，
 * provider 是参数；一次委派 = 一个自包含任务 = 一个最终答案。
 * 中间流量不进父会话（独立 trace 文件），失败给安全诊断。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  startSubagent,
  SUBAGENT_LIMITS,
  type SubagentProvider,
} from "./subagent-seam.js";

export interface DelegateHooks {
  /** Cortex userData 目录（轨迹落 userData/subagents/）。 */
  userDataDir: () => string;
  /** 父会话 cwd（子 agent 在同一工作目录里干活）。 */
  cwd: () => string;
}

function text(body: string) {
  return {
    content: [{ type: "text" as const, text: body }],
    details: {},
  };
}

export function buildDelegateTaskTool(hooks: DelegateHooks): ToolDefinition {
  return {
    name: "delegate_task",
    label: "委派子任务",
    description:
      "把一个自包含的子任务委派给外部 agent CLI（claude-code 或 codex）在同一个工作目录里执行，只返回最终答案。适合：让另一个模型独立完成一个明确的小任务（改一批文件、跑一次排查、写一份报告）。任务文本必须自包含——子 agent 看不到本会话的任何上下文。中间过程不返回；要细节看返回的 tracePath。",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: false, openWorldHint: true },
    promptGuidelines: [
      "任务必须自包含：把需要的文件路径、约束、验收标准全部写进 task。",
      "一次委派一件事；大活拆成多次委派，每次一个明确交付。",
      "allowEdits 才允许子 agent 改文件；只读任务不要开。",
    ],
    parameters: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["claude-code", "codex"], description: "外部 agent 提供方" },
        label: { type: "string", description: "短任务标签（如 \"修复登录页样式\"）" },
        task: { type: "string", description: `自包含任务文本（≤${SUBAGENT_LIMITS.maxTaskChars} 字符）：路径、约束、验收标准全写清` },
        allowEdits: { type: "boolean", description: "允许子 agent 修改文件（默认 false=只读分析）" },
        timeoutMs: { type: "number", description: `超时毫秒（默认 ${SUBAGENT_LIMITS.defaultTimeoutMs}，上限 ${SUBAGENT_LIMITS.maxTimeoutMs}）` },
      },
      required: ["provider", "label", "task"],
    },
    execute: async (_id: string, params: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const provider = p.provider === "codex" ? "codex" : p.provider === "claude-code" ? "claude-code" : null;
      if (!provider) return text("provider 必须是 claude-code 或 codex。");
      const label = typeof p.label === "string" ? p.label.trim() : "";
      const task = typeof p.task === "string" ? p.task : "";
      if (!label || !task.trim()) return text("label 与 task 必填。task 必须自包含（子 agent 看不到本会话）。");
      try {
        const result = await startSubagent(
          hooks.userDataDir(),
          {
            label,
            task,
            cwd: hooks.cwd(),
            allowEdits: p.allowEdits === true,
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
          },
          provider as SubagentProvider,
        );
        const head = result.ok
          ? `✅ ${provider} 完成「${label}」（${Math.round(result.durationMs / 1000)}s）`
          : `⚠️ ${provider} 委派「${label}」未成功（${Math.round(result.durationMs / 1000)}s${result.timedOut ? "，超时" : ""}）`;
        return text(
          [
            head,
            "",
            result.answer,
            "",
            `---`,
            `轨迹（中间过程）：${result.tracePath}`,
          ].join("\n"),
        );
      } catch (e) {
        return text(`委派失败：${(e as Error).message}`);
      }
    },
  };
}
