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
  startSubagentsParallel,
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

/**
 * delegate_parallel —— 一次编排多个子代理并行跑。
 *
 * 与 delegate_task 的分工：delegate_task 是"一次一件事"（同步等待，
 * 父会话拿到答案再继续）；delegate_parallel 是"一批互不依赖的事"——
 * 读不同模块写各自的报告、跨目录排查等，串行只浪费 wall time。
 * 并发池上限 ${SUBAGENT_LIMITS.maxParallel}，单批上限 ${SUBAGENT_LIMITS.maxBatch}。
 */
export function buildDelegateParallelTool(hooks: DelegateHooks): ToolDefinition {
  return {
    name: "delegate_parallel",
    label: "并行委派",
    description:
      `一次编排多个外部 agent 子任务并行执行（并发上限 ${SUBAGENT_LIMITS.maxParallel}，单批上限 ${SUBAGENT_LIMITS.maxBatch}），全部结束后返回逐条结果。适合：互不依赖的批量分析/报告/排查。每个任务仍必须自包含；allowEdits 的写任务各自进独立 worktree，互不踩踏。等待全部完成后才返回——需要边跑边收结果的用 delegate_task 逐个来。`,
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: false, openWorldHint: true },
    promptGuidelines: [
      "只把**互不依赖**的任务放进同一批；后一个任务依赖前一个结果时，必须分轮委派。",
      "每个任务的 task 与单任务委派一样必须自包含（子 agent 看不到本会话）。",
      "返回是逐条汇总；单条失败不影响其它任务，失败的可再单独委派重试。",
    ],
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: `子任务列表（≤${SUBAGENT_LIMITS.maxBatch} 条）`,
          items: {
            type: "object",
            properties: {
              provider: { type: "string", enum: ["claude-code", "codex"], description: "外部 agent 提供方" },
              label: { type: "string", description: "短任务标签" },
              task: { type: "string", description: `自包含任务文本（≤${SUBAGENT_LIMITS.maxTaskChars} 字符）` },
              allowEdits: { type: "boolean", description: "允许子 agent 修改文件（默认 false；写任务各自进独立 worktree）" },
              timeoutMs: { type: "number", description: `单任务超时毫秒（上限 ${SUBAGENT_LIMITS.maxTimeoutMs}）` },
            },
            required: ["provider", "label", "task"],
          },
        },
      },
      required: ["tasks"],
    },
    execute: async (_id: string, params: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const raw = Array.isArray(p.tasks) ? p.tasks : [];
      if (raw.length === 0) return text("tasks 不能为空。");
      if (raw.length > SUBAGENT_LIMITS.maxBatch) {
        return text(`一次最多 ${SUBAGENT_LIMITS.maxBatch} 个子任务（收到 ${raw.length}），请拆成多轮委派。`);
      }
      const entries: Array<{ provider: SubagentProvider; req: { label: string; task: string; cwd: string; allowEdits: boolean; timeoutMs?: number } }> = [];
      for (let i = 0; i < raw.length; i++) {
        const t = (raw[i] ?? {}) as Record<string, unknown>;
        const provider = t.provider === "codex" ? "codex" : t.provider === "claude-code" ? "claude-code" : null;
        const label = typeof t.label === "string" ? t.label.trim() : "";
        const task = typeof t.task === "string" ? t.task : "";
        if (!provider) return text(`tasks[${i}].provider 必须是 claude-code 或 codex。`);
        if (!label || !task.trim()) return text(`tasks[${i}] 的 label 与 task 必填，且 task 必须自包含。`);
        entries.push({
          provider,
          req: {
            label,
            task,
            cwd: hooks.cwd(),
            allowEdits: t.allowEdits === true,
            ...(typeof t.timeoutMs === "number" ? { timeoutMs: t.timeoutMs } : {}),
          },
        });
      }
      try {
        const { results, totalMs } = await startSubagentsParallel(hooks.userDataDir(), entries);
        const okCount = results.filter((r) => r.ok).length;
        const lines: string[] = [
          `并行编排完成：${results.length} 个子任务（${okCount} 成功 / ${results.length - okCount} 失败），总耗时 ${Math.round(totalMs / 1000)}s，并发上限 ${SUBAGENT_LIMITS.maxParallel}。`,
          "",
        ];
        for (const r of results) {
          lines.push(
            [
              `[${r.index + 1}] ${r.ok ? "✅" : "⚠️"} ${r.provider}「${r.label}」（${Math.round(r.durationMs / 1000)}s${r.timedOut ? "，超时" : ""}）`,
              r.answer.length > 8_000 ? `${r.answer.slice(0, 8_000)}…(+${r.answer.length - 8_000} 字，全文见轨迹)` : r.answer,
              `轨迹：${r.tracePath}`,
              "",
            ].join("\n"),
          );
        }
        return text(lines.join("\n"));
      } catch (e) {
        return text(`并行编排失败：${(e as Error).message}`);
      }
    },
  };
}
