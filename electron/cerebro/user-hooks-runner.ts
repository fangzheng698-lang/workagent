/**
 * 用户 hooks 的执行器 —— 副作用层（起子进程、超时、输出截断）。
 *
 * 判定逻辑全在 `user-hooks.ts`（纯函数，可单测）；这里只负责"真的跑"。
 *
 * ## 三条硬约束
 *
 * 1. **超时必杀**。一个卡住的 hook 会冻住整个 agent —— 用户看到的是
 *    "卡住了"，没有任何线索指向他的 hook 脚本。到点 SIGKILL。
 * 2. **输出有上限**。hook 打印整份日志塞进上下文会吃掉窗口。
 * 3. **失败不阻断主流程**。hook 崩了、超时了，默认当"没说话"，
 *    而不是让 agent 停下来 —— 除非它明确要 block（退出码 2 或
 *    JSON `{block:true}`）。
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  hookEnv,
  interpretHookOutput,
  parseHooksConfig,
  truncateHookOutput,
  type HookParseResult,
  type HookSpec,
} from "./user-hooks.js";

export const HOOKS_FILENAME = "policy-hooks.json";

/** hooks 配置路径（userData 未配置时返回 null）。 */
export function hooksPath(userDataDir: string | undefined): string | null {
  if (!userDataDir) return null;
  return path.join(userDataDir, HOOKS_FILENAME);
}

/**
 * 默认 hooks 文件内容。
 *
 * 注意 `enabled: false` —— hooks 能执行任意命令，默认必须是关的。
 * 给一份"看得见但没启用"的样板，用户改一个字段就能用；而不是给一份
 * 空文件让他不知道怎么写，或者给一份启用状态的文件让他无意识执行命令。
 */
export const DEFAULT_HOOKS_FILE = `{
  "_comment": "生命周期 hooks。默认关闭 —— hooks 会执行任意 shell 命令，请确认内容后再启用。",
  "_syntax": "event 取 session_start/session_shutdown/before_agent_start/agent_end/agent_settled/turn_start/turn_end/tool_call/tool_execution_end/message_end/session_before_compact/session_compact；退出码 2 或 stdout 输出 {\\"block\\":true,\\"reason\\":\\"...\\"} 可阻断 tool_call",
  "enabled": false,
  "on": [
    {
      "event": "tool_execution_end",
      "tool": "bash",
      "command": "echo \\"$(date +%T) bash 执行完成\\" >> /tmp/cortex-hook.log",
      "timeoutMs": 5000
    }
  ]
}
`;

/**
 * 读 hooks 配置。文件不存在 / 解析失败都返回"关闭 + 空列表"。
 *
 * fail-closed：配置坏了等于没配 hooks，而不是"有 hooks 但不知道是哪些"。
 */
export function loadUserHooks(userDataDir: string | undefined): HookParseResult {
  const p = hooksPath(userDataDir);
  if (!p) return { enabled: false, hooks: [], errors: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    return parseHooksConfig(raw);
  } catch (e) {
    /* 文件不存在是正常情况；JSON 坏了要报出来，否则用户以为生效了 */
    const msg = (e as Error).message;
    if (/ENOENT/.test(msg)) return { enabled: false, hooks: [], errors: [] };
    return { enabled: false, hooks: [], errors: [`配置解析失败：${msg}`] };
  }
}

/** 首次启动铺样板（已存在则不动）。 */
export function ensureHooksFile(userDataDir: string | undefined): boolean {
  const p = hooksPath(userDataDir);
  if (!p) return false;
  try {
    if (fs.existsSync(p)) return false;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, DEFAULT_HOOKS_FILE, { encoding: "utf-8", flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export interface HookRunResult {
  /** 是否要求阻断本次调用。 */
  block: boolean;
  reason: string;
  /** 供 UI/trace 展示的一句话。 */
  summary: string;
  /** 超时被杀。与"正常退出"区分开，否则用户分不清是脚本慢还是脚本错。 */
  timedOut: boolean;
  exitCode: number | null;
}

/**
 * 跑一条 hook。
 *
 * 命令走 `spawn(command, { shell: true })` —— 与 Claude Code 一致，
 * 允许用户在配置里写管道、重定向。这点很重要：hooks 的常见用法就是
 * `... | jq -r .x`，不让用 shell 会废掉大半用例。
 *
 * 安全上的补偿：hooks 默认关闭、必须显式 enabled，且这是**用户自己
 * 写的配置**，不是模型生成的。模型改不了这个文件（它在 userData 下，
 * 不在会话工作区内）。
 */
export async function runHook(
  hook: HookSpec,
  ctx: {
    /**
     * 事件名。**必填**，且不从 `hook.event` 兜底 ——
     * 这是刻意让调用方显式给出：hook 可能被复用在"当前事件"与
     * "重新触发一次"两种场景，悄悄兜底会让 env 里的值骗人。
     */
    event: string;
    tool?: string;
    sessionId?: string;
    workspace?: string;
    payload?: unknown;
  },
): Promise<HookRunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";

    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      const verdict = interpretHookOutput({ code, stdout, stderr });
      /**
       * 超时的处理要单独说清：**不当成 block**。
       *
       * 理由：hook 慢不等于它想拒绝。当成 block 会让用户遇到"我的 hook
       * 有个网络调用超时了，结果所有工具都不能用"这种莫名其妙的故障。
       * 超时只记一条 trace，主流程继续。
       */
      const summary = timedOut
        ? `hook 超时（${hook.timeoutMs}ms）已终止`
        : err
          ? `hook 启动失败：${err.message}`
          : verdict.block
            ? `hook 阻断：${verdict.reason}`
            : `hook 通过（exit ${code}）`;
      resolve({
        block: verdict.block && !timedOut,
        reason: timedOut ? "" : verdict.reason,
        summary,
        timedOut,
        exitCode: code,
      });
    };

    let child;
    try {
      child = spawn(hook.command, {
        shell: true,
        cwd: ctx.workspace || undefined,
        env: { ...process.env, ...hookEnv(ctx) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      finish(null, e as Error);
      return;
    }

    /**
     * 通过 stdin 送事件上下文（JSON）。
     *
     * 为什么不用命令行参数：JSON 里有引号、换行、中文，拼进命令行要
     * 处理转义，容易在不同 shell 下出错。stdin 是干净的通道。
     */
    try {
      child.stdin?.end(JSON.stringify(ctx.payload ?? {}));
    } catch {
      /* 已经退出的子进程写不进去，忽略 */
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已经死了 */
      }
    }, hook.timeoutMs);

    child.stdout?.on("data", (d: Buffer) => {
      /* 边跑边截断：等它输出完再截，中途可能已经吃了几个 G 内存 */
      if (stdout.length < 64_000) stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 64_000) stderr += d.toString();
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      finish(null, e);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code);
    });
  });
}

/**
 * 跑同一事件的**所有** hook。
 *
 * 语义：任一 hook 要求 block 就 block（与规则审批的 deny 恒赢同理 ——
 * 更严的一方说了算）。全部跑完而不是短路，是为了让 trace 里能看到
 * 完整的 hook 执行情况；阻塞理由取**第一条**，因为那是用户最可能
 * 关心的。
 */
export async function runHooks(
  hooks: HookSpec[],
  ctx: { event: string; tool?: string; sessionId?: string; workspace?: string; payload?: unknown },
): Promise<{ block: boolean; reason: string; results: HookRunResult[] }> {
  const results: HookRunResult[] = [];
  let block = false;
  let reason = "";

  for (const h of hooks) {
    /**
     * event 用**调用方给的** ctx.event，不用 `h.event`。
     *
     * 两者通常相同，但 `runHooks` 也用于"按事件名筛过一组 hook 一起跑"
     * 的场景；用 h.event 会在那种场景下把 env 写错成单条 hook 的事件。
     */
    const r = await runHook(h, { ...ctx });
    results.push(r);
    if (r.block && !block) {
      block = true;
      reason = r.reason;
    }
  }
  return { block, reason, results };
}

/** 把 hook 输出整理成能塞进 trace 的一行。 */
export function summarizeHookRun(results: HookRunResult[]): string {
  if (results.length === 0) return "";
  return truncateHookOutput(results.map((r) => r.summary).join("；"), 500);
}
