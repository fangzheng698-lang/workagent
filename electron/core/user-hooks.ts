/**
 * 用户可注册的生命周期 hooks —— 纯逻辑（解析 + 匹配 + 组装命令）。
 *
 * ## 这个模块解决的是 D，不是 A
 *
 * A 说的是「生命周期挂载点数量」：SDK 提供 44 个事件，我们只用了 8 个。
 * 那是**我们自己的**挂载点少，接上就行。
 *
 * D 说的是「插件化扩展」：Claude Code 的 plugin 能打包 hooks + commands
 * + agents + MCP 一起分发，而 Cortex 的插件单位只有"技能"（一段
 * SKILL.md）和"能力"（MCP 工具）—— **没法分发"在某个生命周期点自动
 * 执行的行为"**。
 *
 * 这两件事的交点就是本模块：把 hooks 从"写死在 pi-runtime.ts 里的
 * 8 个 pi.on(...)"变成"用户/插件声明在配置文件里、由我们统一挂载"。
 * 接上之后 A 和 D 是同一个动作的两面。
 *
 * ## 为什么配置里写 shell 命令而不是 JS
 *
 * Claude Code 的 hooks 就是 shell 命令（`"command": "..."`）。跟着它
 * 走有三个好处：
 *
 *   1. 零沙箱问题 —— 起个子进程，不用把用户代码 inject 进主进程
 *   2. 语言无关 —— 用户用 python/node/bash 都行
 *   3. 失败隔离 —— hook 崩了不影响 agent 主流程
 *
 * 代价是慢（每次 fork 一个进程）。所以只允许挂在**非高频**事件上：
 * `tool_call` 这种每次工具调用都触发的，挂 shell 会明显拖慢。
 *
 * ## 安全边界（这是本模块最要紧的部分）
 *
 * hooks 能执行任意命令 = 它是一个**执行入口**。所以：
 *   · 默认**关闭**，必须在配置里显式 `"enabled": true`
 *   · 拦下 `tool_call` 的 hook 只能 *拒绝*（block），不能替用户放行
 *   · 输出有上限（防止 hook 刷屏把上下文吃掉）
 *   · 超时必杀（防止一个卡住的 hook 冻住整个 agent）
 */

/** 允许挂钩的事件。**只列非高频的** —— 见顶部关于 fork 成本的说明。 */
export const HOOK_EVENTS = [
  "session_start",
  "session_shutdown",
  "before_agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "tool_call",
  "tool_execution_end",
  "message_end",
  "session_before_compact",
  "session_compact",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * §为什么没有 `tool_execution_update` / `message_update` / `provider_stream_event`
 *
 * 那三个是**流式**事件，一次回答里会触发几十上百次。挂 shell 命令意味着
 * 几十次 fork —— 会让响应明显变慢。它们是给进程内扩展用的，不是给
 * 用户脚本用的。想让用户挂钩子，得先有一层"在进程内跑 JS"的机制，
 * 那是另一个工程，不在本次范围。
 */
export const STREAMING_EVENTS_OMITTED = [
  "tool_execution_update",
  "message_update",
  "provider_stream_event",
  "ui_prompt",
  "resources_discover",
] as const;

export interface HookSpec {
  /** 挂哪个事件。 */
  event: HookEvent;
  /** 要执行的命令。 */
  command: string;
  /** 只在工具名匹配时触发（仅 tool_call / tool_execution_end 有意义）。 */
  tool?: string;
  /** 超时毫秒，默认 10s，上限 60s。 */
  timeoutMs: number;
  /** 原始下标（报错时指回配置文件里的第几条）。 */
  index: number;
}

export interface HookParseResult {
  enabled: boolean;
  hooks: HookSpec[];
  /** 逐条错误（**不因一条错就全丢**，但要让人看见）。 */
  errors: string[];
}

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;

/**
 * 解析 hooks 配置。
 *
 * 支持两种写法，都映射到同一个结构：
 *
 *   1. `{ "hooks": { "enabled": true, "on": [ {...}, ... ] } }`  （推荐）
 *   2. `{ "enabled": true, "hooks": [ {...}, ... ] }`            （简写）
 *
 * 为什么两种都收：文档里最容易被抄的是简写，不收会让人以为没生效，
 * 然后放弃。
 */
export function parseHooksConfig(raw: unknown): HookParseResult {
  const errors: string[] = [];
  const hooks: HookSpec[] = [];

  if (!raw || typeof raw !== "object") {
    return { enabled: false, hooks: [], errors: ["配置不是对象"] };
  }
  const o = raw as Record<string, unknown>;

  /**
   * 默认关闭。这是安全默认 —— hooks 能跑任意命令，一个从别处拷来的
   * 配置文件不该因为"有 hooks 字段"就自动开始执行。
   */
  const enabled = o.enabled === true;

  let list: unknown = o.on ?? o.hooks;
  /* 兼容 { hooks: { enabled, on: [...] } } 这种包一层的写法 */
  const inner = o.hooks;
  if (!Array.isArray(list) && inner && typeof inner === "object" && !Array.isArray(inner)) {
    const box = inner as Record<string, unknown>;
    list = box.on ?? box.hooks;
    if (!Array.isArray(list)) list = undefined;
  }
  if (!Array.isArray(list)) {
    return { enabled, hooks: [], errors: enabled ? ["缺少 on/hooks 数组"] : [] };
  }

  list.forEach((item, i) => {
    if (!item || typeof item !== "object") {
      errors.push(`第 ${i + 1} 条不是对象`);
      return;
    }
    const h = item as Record<string, unknown>;

    const event = String(h.event ?? "");
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
      /**
       * 这里要**明确区分**"拼错了"和"是流式事件、我们故意不支持"。
       * 两种情况都拒绝，但提示不同 —— 否则用户会去查自己的拼写。
       */
      if ((STREAMING_EVENTS_OMITTED as readonly string[]).includes(event)) {
        errors.push(`第 ${i + 1} 条：${event} 是流式事件，一次回答触发数十次，不支持挂外部命令`);
      } else {
        errors.push(`第 ${i + 1} 条：未知事件 "${event}"`);
      }
      return;
    }

    const command = typeof h.command === "string" ? h.command.trim() : "";
    if (!command) {
      errors.push(`第 ${i + 1} 条：command 不能为空`);
      return;
    }

    let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
    if (h.timeoutMs !== undefined) {
      const n = Number(h.timeoutMs);
      if (!Number.isFinite(n) || n < 100) {
        errors.push(`第 ${i + 1} 条：timeoutMs 太小或非法`);
        return;
      }
      timeoutMs = Math.min(Math.floor(n), MAX_HOOK_TIMEOUT_MS);
    }

    const tool = typeof h.tool === "string" && h.tool.trim() ? h.tool.trim().toLowerCase() : undefined;

    hooks.push({ event: event as HookEvent, command, tool, timeoutMs, index: i });
  });

  return { enabled, hooks, errors };
}

/**
 * 该 hook 是否应对本次调用触发。
 *
 * `tool` 过滤只对工具类事件有意义；挂在 `turn_end` 上的 hook 带个
 * `tool` 字段是无意义的，忽略即可（不报错 —— 配置多写一个字段不该
 * 让整条 hook 失效）。
 */
export function hookMatches(hook: HookSpec, toolName?: string): boolean {
  if (!hook.tool) return true;
  if (!toolName) return false;
  return hook.tool === toolName.toLowerCase();
}

/** hook 进程的环境变量：把事件上下文传进去，不靠命令行拼 JSON。 */
export function hookEnv(input: {
  event: string;
  tool?: string;
  sessionId?: string;
  workspace?: string;
}): Record<string, string> {
  const env: Record<string, string> = { CEREBRO_HOOK_EVENT: input.event };
  if (input.tool) env.CEREBRO_HOOK_TOOL = input.tool;
  if (input.sessionId) env.CEREBRO_HOOK_SESSION = input.sessionId;
  if (input.workspace) env.CEREBRO_HOOK_WORKSPACE = input.workspace;
  return env;
}

/**
 * 解析 hook 的 stdout，决定它对本次调用的影响。
 *
 * 约定（与 Claude Code 的 hook 输出语义对齐）：
 *   · 退出码 0 + 无特殊标记 → 通过
 *   · 退出码 2              → **阻断**（stderr 作为理由）
 *   · stdout 里出现 `{"block":true,"reason":"..."}` → 阻断
 *
 * 为什么不用"退出码非 0 就阻断"：hook 自己出 bug（比如脚本语法错）时
 * 退出码也是非 0。那种情况下阻断会让用户莫名卡住，而他真正应该看到
 * 的是"你的 hook 写错了"。所以只有**明确的** 2 才算阻断意图。
 */
export function interpretHookOutput(input: {
  code: number | null;
  stdout: string;
  stderr: string;
}): { block: boolean; reason: string } {
  const out = (input.stdout ?? "").trim();

  /* 先看显式 JSON —— 它比退出码更明确，优先采纳 */
  if (out) {
    try {
      const j = JSON.parse(out) as { block?: unknown; reason?: unknown };
      if (j && j.block === true) {
        return { block: true, reason: String(j.reason ?? "hook 拒绝") };
      }
    } catch {
      /* 不强制 JSON：hook 打印点人话是合理的输出方式，忽略即可 */
    }
  }

  if (input.code === 2) {
    return { block: true, reason: (input.stderr ?? "").trim() || "hook 退出码 2" };
  }
  return { block: false, reason: "" };
}

/**
 * 截断 hook 输出。
 *
 * 必要性：hook 打印整份日志（十万行）塞进上下文，会直接把窗口吃掉。
 * 保留头尾各一段 —— 开头通常有结论，结尾通常有错误。
 */
export function truncateHookOutput(text: string, max = 4000): string {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  const half = Math.floor((max - 40) / 2);
  return `${t.slice(0, half)}\n…（省略 ${t.length - max} 字符）…\n${t.slice(-half)}`;
}
