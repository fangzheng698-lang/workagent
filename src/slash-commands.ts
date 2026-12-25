/**
 * 对话框里真正执行的斜杠命令。
 *
 * 不是 Pi CLI 的命令表。只收 Cortex 已经有接口、但输入框里打不出来的那些。
 * 技能名不在这里：`/技能名` 仍然插进输入框，由模型去读。
 */

/** 与 Pi SDK 的 ThinkingLevel 一致。少一档，补全里就选不到，主进程也会拒。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

export const EXECUTABLE_SLASH = ["compact", "undo", "thinking", "rewind", "worktree"] as const;

export type SlashAction =
  | { kind: "send" }
  | { kind: "steer" }
  | { kind: "compact" }
  | { kind: "undo" }
  | { kind: "thinking"; level: ThinkingLevelName }
  /**
   * 切换专家。`/expert` 无参 = 列出全部；`/expert <名字或id>` = 切换；
   * `/expert coding` 回到底座。渲染层按当前专家表解析名字。
   */
  | { kind: "expert"; target: string | null }
  /**
   * 派生 worktree 隔离工作区并新建会话（多会话治理 P3 / A6）。
   * 分支名已过渲染层轻校验；严格校验与 git 执行都在主进程。
   */
  | { kind: "worktree"; branch: string }
  /**
   * 打开回退菜单（对齐 Claude Code 的 `/rewind`）。
   *
   * 带参数时直接执行而不弹菜单 —— `code` / `conversation` / `both`
   * 三种范围与 SDK 侧一致，方便只想退文件（或只退对话）的人一步到位。
   */
  | { kind: "rewind"; scope: RewindScopeArg | null }
  | { kind: "reject"; message: string };

export type RewindScopeArg = "both" | "code" | "conversation";

function isThinkingLevel(v: string): v is ThinkingLevelName {
  return (THINKING_LEVELS as readonly string[]).includes(v);
}

export interface SlashClassifyOpts {
  /**
   * 已安装技能名。`/技能名` 仍是给模型的文本，不能当成不认识的命令拦掉。
   * 只认第一个词，且必须整词相等：`/foo bar` 不是技能插入。
   */
  skillNames?: readonly string[];
  /** 已注册专家（id + name），`/expert <名字>` 的解析表。 */
  expertNames?: ReadonlyArray<{ id: string; name: string }>;
}

/**
 * 行首 `/` 怎么处理。
 *
 * - 空、或不是行首 `/`：普通消息
 * - `/compact`：压缩
 * - `/thinking` 不带档位：要求写明档位，不发给模型
 * - `/thinking <档位>`：切档
 * - `/技能名`（无参数、名字在技能表里）：普通消息，由模型去读
 * - 其他 `/命令`：不认识，不发给模型（避免和 Pi 的扩展命令双触发）
 */
export function classifySlash(text: string, opts: SlashClassifyOpts = {}): SlashAction {
  const line = text.trim();
  if (!line.startsWith("/")) return { kind: "send" };
  const body = line.slice(1).trim();
  const [name, ...rest] = body.split(/\s+/);
  const arg = rest.join(" ").trim();
  if (!name) return { kind: "reject", message: "空命令。可用 /compact、/undo、/thinking <档位>" };

  if (name === "compact") {
    if (arg) return { kind: "reject", message: "/compact 不接受参数。直接选中或回车即可压缩。" };
    return { kind: "compact" };
  }
  if (name === "undo") {
    if (arg) return { kind: "reject", message: "/undo 不接受参数。它只撤销最近一次成功的文件改动。" };
    return { kind: "undo" };
  }
  if (name === "thinking") {
    if (!arg) {
      return { kind: "reject", message: `请写明档位：/thinking ${THINKING_LEVELS.join("|")}` };
    }
    if (!isThinkingLevel(arg)) {
      return { kind: "reject", message: `不认识的档位「${arg}」。可用 ${THINKING_LEVELS.join("、")}` };
    }
    return { kind: "thinking", level: arg };
  }
  if (name === "rewind") {
    /**
     * 不带参数 → 弹菜单（和 Claude Code 一样）。
     * 带参数 → 直接退到**最近一个**检查点，省一次点击。
     */
    if (!arg) return { kind: "rewind", scope: null };
    if (arg === "both" || arg === "code" || arg === "conversation") {
      return { kind: "rewind", scope: arg };
    }
    return {
      kind: "reject",
      message: `不认识的回退范围「${arg}」。可用 /rewind、/rewind code、/rewind conversation、/rewind both`,
    };
  }
  if (name === "expert") {
    /**
     * /expert        → 列出全部专家（渲染层渲染选择）
     * /expert coding → 回到底座
     * /expert 投标    → 按名字（含前缀）匹配，唯一命中才切
     */
    return { kind: "expert", target: arg || null };
  }
  if (name === "worktree") {
    /**
     * /worktree <分支> → 派生隔离工作区并新建会话（多会话治理 P3 / A6）。
     * 缺参数给用法不静默；分支名严格校验在主进程（参数化 git，无注入面），
     * 这里只拦空参数和明显带空格的输入，让用户早点看到错误。
     */
    if (!arg) return { kind: "reject", message: "用法：/worktree <分支名>。将在当前仓库的 .worktrees/ 下派生并新建会话。" };
    if (/\s/.test(arg)) return { kind: "reject", message: "分支名不能含空格（子目录用 - 或 / 分隔）。" };
    return { kind: "worktree", branch: arg };
  }
  if (!arg && opts.skillNames?.includes(name)) return { kind: "send" };
  return {
    kind: "reject",
    message: `不认识 /${name}。对话框只执行 /compact、/undo、/thinking、/rewind 和 /worktree。`,
  };
}

/**
 * 执行中再发一条：插话，不排队。
 * 斜杠命令不插话，仍走 classifySlash。
 */
export function classifyOutgoing(
  text: string,
  streaming: boolean,
  opts: SlashClassifyOpts = {},
): SlashAction {
  const slash = classifySlash(text, opts);
  if (slash.kind !== "send") return slash;
  if (streaming && text.trim()) return { kind: "steer" };
  return { kind: "send" };
}
