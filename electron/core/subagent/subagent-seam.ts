/**
 * subagent seam —— 统一委派接口（设计对齐 deepseek-harness 的 subagent
 * seam：所有外部 agent 后端走同一个 startActivation，模型只见一个工具）。
 *
 * ## 核心语义（抄 deepseek-harness subagent-claude-code 的取舍）
 *
 *   · 每次委派 = 一个**自包含文本任务** → 子进程 → **只回最终答案**；
 *   · 子 agent 的中间推理、工具流量、stderr **不进父会话**——它们写进
 *     独立的 subagent-<id>.trace.jsonl，父会话只记委派元数据；
 *   · 子进程在父 workspace 的 cwd 里跑（共享工作目录是委派的意义所在）；
 *   · 超时硬杀；结果要么是答案，要么是安全的失败诊断。
 *
 * ## 与 deepseek-harness 的差异（有意为之）
 *
 *   · 不做 agent-team / 任务 DAG（Cortex 的 task 工具已有，二期再接
 *     blockedBy）；不做 ACP server；不做 hooks 方言桥。
 *   · 权限：claude 用 --permission-mode，codex 用 -s sandbox；**绝不**
 *     默认 bypass——外部 agent 的破坏面不在 Cortex 审批体系内，必须
 *     由调用方（工具参数）显式声明放宽，且写进轨迹。
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createWorktree, planEditWorktree, type GitRunner } from "../worktree.js";

export const SUBAGENT_LIMITS = {
  maxTaskChars: 32_000,
  maxResultChars: 64_000,
  defaultTimeoutMs: 10 * 60_000,
  maxTimeoutMs: 30 * 60_000,
  /** 并行编排：同时跑的子代理上限。外部 CLI 各自起整套进程树，
   *  4 个并发已经会抢 CPU/磁盘/API 配额，更多只会让每个都变慢。 */
  maxParallel: 4,
  /** 单次编排的子任务数上限。超过这个数模型应该拆多轮委派。 */
  maxBatch: 8,
} as const;

export type SubagentProvider = "claude-code" | "codex";

export interface SubagentStartRequest {
  /** 短任务标签（进轨迹与父会话回执）。 */
  label: string;
  /** 自包含任务文本：子 agent 看不到父会话，一切上下文都在这里。 */
  task: string;
  /** 工作目录（默认父会话 cwd）。子 agent 在这里改文件。 */
  cwd?: string;
  /** 允许子 agent 自主改文件（claude: acceptEdits；codex: workspace-write）。 */
  allowEdits?: boolean;
  timeoutMs?: number;
  /** 测试注入。生产不传，走真实 git。 */
  runGit?: GitRunner;
}

export interface SubagentResult {
  ok: boolean;
  provider: SubagentProvider;
  /** 子 agent 的最终答案（或失败诊断）。 */
  answer: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  /** 独立轨迹文件路径（中间流量都在这里，父会话不展开）。 */
  tracePath: string;
  error?: string;
}

/** 子 agent 轨迹目录（userData/subagents）。 */
export function subagentTraceDir(userDataDir: string): string {
  return path.join(userDataDir, "subagents");
}

/** 追加一条轨迹记录（JSONL）。子 agent 的中间流量只落这里。 */
export function appendSubagentTrace(
  tracePath: string,
  record: Record<string, unknown>,
): void {
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    fs.appendFileSync(tracePath, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, "utf8");
  } catch {
    /* 轨迹写失败不阻塞委派主链路 */
  }
}

/**
 * allowEdits 为真时，子进程不得写父目录。
 * 未提交改动、不是 git 仓库、建树失败，都拒绝，不退回父目录。
 */
export function isolateEditCwd(
  parentCwd: string,
  req: Pick<SubagentStartRequest, "allowEdits" | "label" | "runGit">,
): { ok: true; cwd: string } | { ok: false; reason: string } {
  if (req.allowEdits !== true) return { ok: true, cwd: parentCwd };
  const plan = planEditWorktree(parentCwd, req.label || "edit", req.runGit, {
    rootExists: req.runGit ? () => true : undefined,
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  const created = createWorktree(plan.worktrees[0], plan.repoRoot, req.runGit);
  if (!created.ok || !created.path) {
    return { ok: false, reason: created.error || "worktree 创建失败" };
  }
  return { ok: true, cwd: created.path };
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…(+${text.length - max} chars)` : text;
}

/** 统一委派入口。解析 provider → spawn → 收集 → 截断 → 轨迹。 */
export async function startSubagent(
  userDataDir: string,
  req: SubagentStartRequest,
  provider: SubagentProvider,
): Promise<SubagentResult> {
  if (!req.task.trim()) throw new Error("task is required");
  if (req.task.length > SUBAGENT_LIMITS.maxTaskChars) throw new Error(`task too long (max ${SUBAGENT_LIMITS.maxTaskChars} chars)`);
  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? SUBAGENT_LIMITS.defaultTimeoutMs, 5_000), SUBAGENT_LIMITS.maxTimeoutMs);
  const parentCwd = path.resolve(req.cwd ?? process.cwd());
  if (!fs.existsSync(parentCwd)) throw new Error(`cwd does not exist: ${parentCwd}`);
  const isolated = isolateEditCwd(parentCwd, req);
  if (!isolated.ok) {
    return {
      ok: false,
      provider,
      answer: isolated.reason,
      durationMs: 0,
      exitCode: null,
      timedOut: false,
      tracePath: "",
      error: "worktree-refused",
    };
  }
  const cwd = isolated.cwd;

  const startedAt = Date.now();
  const tracePath = path.join(subagentTraceDir(userDataDir), `subagent-${startedAt.toString(36)}-${provider}.trace.jsonl`);
  appendSubagentTrace(tracePath, { event: "start", provider, label: req.label, cwd, timeoutMs, allowEdits: req.allowEdits === true, taskChars: req.task.length });

  const { cmd, args, env } = buildCommand(provider, req);
  const result = await runOnce(cmd, args, { cwd, timeoutMs, env, tracePath, provider });
  const durationMs = Date.now() - startedAt;

  const answer = extractAnswer(provider, result.stdout, result);
  appendSubagentTrace(tracePath, {
    event: "end",
    ok: result.code === 0 && !result.timedOut,
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs,
    stderrTail: truncate(result.stderr, 2_000),
  });

  if (result.timedOut) {
    return {
      ok: false, provider, answer: `子任务超时（${Math.round(timeoutMs / 1000)}s）被终止。已产生的改动保留在工作目录；可用更小步骤重试。`,
      durationMs, exitCode: result.code, timedOut: true, tracePath, error: "timeout",
    };
  }
  if (!answer.trim()) {
    return {
      ok: false, provider, answer: `子 agent 无输出退出（exit ${result.code}）。诊断见轨迹：${tracePath}`,
      durationMs, exitCode: result.code, timedOut: false, tracePath, error: result.stderr.slice(-500) || `exit ${result.code}`,
    };
  }
  return { ok: result.code === 0, provider, answer: truncate(answer, SUBAGENT_LIMITS.maxResultChars), durationMs, exitCode: result.code, timedOut: false, tracePath };
}

/** 并行编排的单条结果（带序号与标签，供汇总渲染）。 */
export interface ParallelEntryResult extends SubagentResult {
  index: number;
  label: string;
}

/**
 * 并行编排：一次起 N 个子代理，最多 maxParallel 个同时跑，其余排队。
 *
 * 为什么不"全部同时起"：外部 CLI 是完整进程树（Node + API 长连接），
 * 无上限并行 = N 份 CPU/磁盘/API 配额同时抢，每个都变慢，超时误判
 * 随之而来。池化排队让吞吐可控。
 *
 * 为什么允许并行而不是让模型串行调 delegate_task：分析类任务
 * （读不同模块、写不同报告）互不依赖，串行的 wall time 是浪费。
 * allowEdits 的写任务各自进独立 worktree（isolateEditCwd 每次调用
 * 建独立树），并行写不互踩。
 */
export async function startSubagentsParallel(
  userDataDir: string,
  entries: Array<{ provider: SubagentProvider; req: SubagentStartRequest }>,
  opts?: { maxParallel?: number },
): Promise<{ results: ParallelEntryResult[]; totalMs: number }> {
  if (entries.length > SUBAGENT_LIMITS.maxBatch) {
    throw new Error(`一次最多编排 ${SUBAGENT_LIMITS.maxBatch} 个子任务（收到 ${entries.length}），请拆成多轮委派`);
  }
  const maxParallel = Math.min(Math.max(opts?.maxParallel ?? SUBAGENT_LIMITS.maxParallel, 1), SUBAGENT_LIMITS.maxParallel);
  const startedAt = Date.now();
  const results: ParallelEntryResult[] = new Array(entries.length);
  let next = 0;

  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      const { provider, req } = entries[i];
      try {
        const r = await startSubagent(userDataDir, req, provider);
        results[i] = { ...r, index: i, label: req.label };
      } catch (e) {
        results[i] = {
          ok: false, provider,
          answer: `委派异常：${(e as Error).message}`,
          durationMs: 0, exitCode: null, timedOut: false, tracePath: "",
          error: "exception", index: i, label: req.label,
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParallel, entries.length) }, worker));
  return { results, totalMs: Date.now() - startedAt };
}

/** provider → 具体命令行。深拷贝 env 不透传 CORTEX 内部变量。 */
function buildCommand(provider: SubagentProvider, req: SubagentStartRequest): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    // 剥掉 Cortex 自身的环境标记，避免子 agent 递归感知宿主
    if (v !== undefined && !k.startsWith("CEREBRO_") && k !== "ELECTRON_RUN_AS_NODE") env[k] = v;
  }
  // PATH 前缀注入（门禁 stub 用）：SUBAGENT_PATH_PREFIX=/dir1:/dir2
  const pathPrefix = process.env.CEREBRO_SUBAGENT_PATH_PREFIX;
  if (pathPrefix) env.PATH = `${pathPrefix}:${env.PATH ?? ""}`;
  if (provider === "claude-code") {
    const args = ["-p", req.task, "--output-format", "json"];
    if (req.allowEdits) args.push("--permission-mode", "acceptEdits");
    return { cmd: "claude", args, env };
  }
  // codex exec：--json 输出事件流（最后一行 task_complete 带最终答案）
  const args = ["exec", "--json", req.task];
  if (req.allowEdits) args.push("-s", "workspace-write");
  return { cmd: "codex", args, env };
}

interface RunOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 单次子进程运行；stdout 按行写轨迹（中间流量不进父会话）。 */
function runOnce(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv; tracePath: string; provider: SubagentProvider },
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let lineBuf = "";
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      // 按行落轨迹：claude --json 是单个大 JSON；codex --json 是 NDJSON 事件流
      lineBuf += text;
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) appendSubagentTrace(opts.tracePath, { event: "stdout", line: truncate(line, 4_000) });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${e.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) appendSubagentTrace(opts.tracePath, { event: "stdout", line: truncate(lineBuf, 4_000) });
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** 从子 agent 输出抽最终答案。 */
function extractAnswer(provider: SubagentProvider, stdout: string, result: RunOutcome): string {
  if (provider === "claude-code") {
    // --output-format json：{"type":"result","result":"...","is_error":...}
    try {
      const parsed = JSON.parse(stdout) as { type?: string; result?: string; is_error?: boolean };
      if (typeof parsed.result === "string") return parsed.result;
    } catch {
      /* 非 JSON 回退原文 */
    }
    return stdout;
  }
  // codex exec --json：NDJSON，取最后一条 task_complete/agent_message 的消息
  const lines = stdout.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const evt = JSON.parse(lines[i]) as { type?: string; msg?: { message?: string } };
      if (evt.type === "task_complete" && typeof evt.msg?.message === "string") return evt.msg.message;
      if (evt.type === "agent_message" && typeof evt.msg?.message === "string") return evt.msg.message;
    } catch {
      /* 跳过非 JSON 行 */
    }
  }
  return result.timedOut ? "" : stdout.slice(-4_000);
}
