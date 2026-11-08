/**
 * 工具级审批策略 hook（主进程侧）—— 准入链路上真正可 await 的一环。
 *
 * ## 为什么必须搬到主进程（2026-10-26 修的真实缺陷）
 *
 * 之前策略层**只活在渲染层**：`src/permission.ts` 定义了四档策略，
 * 但主进程的 `gateShell` 只认 `partial/full` 两档 trust，完全不知道
 * SessionPolicy 存在。策略的实际生效方式是渲染层的一个 React effect：
 *
 *     emit("approval-request") → 渲染层收到 → 按策略自动调 approve() 作答
 *
 * 也就是说：**审批卡已经弹出来、IPC 已经往返一趟，才由 UI 补一句"同意"**。
 * 这是"事后补答"，不是准入。它带来三个真实问题：
 *
 *   1. **策略不是先决条件**。每次 allow 都要走 emit → 渲染 → effect →
 *      IPC 回来四步；批处理 N 条就是 N 次完整往返 + N 次 UI 抖动。
 *   2. **渲染层一卸载，策略就消失**。窗口关掉/崩溃/切页导致 effect 不跑时，
 *      只剩 60s 超时把所有请求一律拒绝 —— 用户设的"读自动放行"等于没有。
 *   3. **策略 allow 被写成永久授权**。渲染层把 allow 映射成 `"always"`，
 *      主进程据此把工具塞进 `alwaysAllow` —— 那是**会话内永久免审**。
 *      用户本意只是"这个会话别拿读文件烦我"，得到的却是一条绕过记录
 *      （`bypass-audit.ts` 规则 1 正是在报这个）。
 *
 * 现在改成：策略在主进程的准入路径上**先于**审批卡执行。allow 直接放行
 * 且**不写 alwaysAllow**（本次而已），deny 直接拦（不弹卡），只有 ask
 * 才真的去等用户。渲染层不再裁决，只负责下发策略与渲染卡片。
 *
 * ## 判定顺序不可颠倒
 *
 * ```
 *   path-guard（越界改写/拦截）      ← 更早，策略管不到
 *   security-center（危险命令闸）    ← 更早，策略管不到
 *   decideGate（能力证明）           ← 决定"要不要审批"
 *   ★ runPolicyHook（本模块）        ← 决定"要审批时谁来答"
 *   requestApproval（等人 / 超时）
 * ```
 *
 * 这保证了策略**永远不能**绕过 block。它是"审批由谁作答"的开关，
 * 不是"跳过守卫"的后门。
 *
 * ## 四条不可让的规则
 *
 * 1. **会话外路径恒 ask**。`external` 档无论存成什么都按 ask 处理
 *    （sanitize 里也会强制写回 ask）。那是用户本机的真实文件，
 *    一次误放的 `rm` 不可逆，只能人在卡上亲手点。
 * 2. **证明不了只读的一律 ask**。`additive` / 未知来源 / 只读但出网
 *    （fetch）都不给策略放行的资格 —— 只有能力被证明的才进四档。
 * 3. **allow 不产生永久授权**。策略放行只是"本次不打扰"，
 *    绝不写进 `alwaysAllow`（那个只属于用户亲手点的「本会话总是允许」）。
 * 4. **hook 自身失败 → ask，不是 allow**。抛错、超时、脏输入都退回
 *    人工审批。安全侧唯一正确的默认是"没人确认就不动"。
 */
import type { ClassifiedTool } from "./tool-policy.js";

export type PermissionLevel = "allow" | "ask" | "deny";

export interface SessionPolicy {
  read: PermissionLevel;
  write: PermissionLevel;
  exec: PermissionLevel;
  external: PermissionLevel;
}

export type PolicyClass = "read" | "write" | "exec" | "external";

export const POLICY_CLASSES: PolicyClass[] = ["read", "write", "exec", "external"];

/**
 * 默认策略：谨慎。
 *
 * 与 `src/permission.ts` 的 `DEFAULT_POLICY` 同义 —— 进程边界决定了
 * 两边必须各自定义一份（renderer 不能 import main 的代码，见 ADR 0001）。
 * 两边**语义必须一致**，`verify-policy-hook.mjs` 会交叉核对档位与提示词。
 */
export const DEFAULT_POLICY: SessionPolicy = {
  read: "allow",
  write: "ask",
  exec: "ask",
  external: "ask",
};

/**
 * 四档自治度预设 —— **必须与 `src/permission.ts` 语义一致**。
 *
 * 进程边界决定了两边各存一份（renderer 不能 import main 的代码），
 * 但**档位、id、策略值必须逐项相同**，否则 UI 显示"仅规划"而主进程
 * 按"逐项确认"执行 —— 那是最坏的一种不一致：用户以为自己设了更严的档。
 * `verify-policy-hook.mjs` 会交叉核对。
 *
 * 注意 `plan-only` 的 write/exec 是 **deny 而不是 ask**：
 * 这一档存在的意义就是"问都不问，直接拒"。写成 ask 就退化成 cautious 了。
 */
export const AUTONOMY_PRESETS: Array<{ id: string; label: string; policy: SessionPolicy }> = [
  { id: "plan-only", label: "仅规划", policy: { read: "allow", write: "deny", exec: "deny", external: "ask" } },
  { id: "cautious", label: "逐项确认", policy: { read: "allow", write: "ask", exec: "ask", external: "ask" } },
  { id: "balanced", label: "工作区自主", policy: { read: "allow", write: "allow", exec: "ask", external: "ask" } },
  { id: "autonomous", label: "少问", policy: { read: "allow", write: "allow", exec: "allow", external: "ask" } },
];

const isValidLevel = (v: unknown): v is PermissionLevel =>
  v === "allow" || v === "ask" || v === "deny";

/**
 * 清洗策略。
 *
 * 半套策略比没有更危险：缺项的默认值会被"看起来像用户设过"的旧对象
 * 掩盖，所以任何一项非法就**整体回退默认**，而不是逐项兜底。
 *
 * `external` 无条件写回 `ask`（规则 1）—— 即使磁盘/localStorage 里
 * 被改成 allow 也不认。这一条让"改存储绕过审批"这条路径彻底失效。
 */
export function sanitizePolicy(raw: unknown): SessionPolicy {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_POLICY };
  const o = raw as Record<string, unknown>;
  const out = {} as SessionPolicy;
  for (const k of POLICY_CLASSES) {
    if (!isValidLevel(o[k])) return { ...DEFAULT_POLICY };
    out[k] = o[k];
  }
  out.external = "ask";
  return out;
}

/**
 * 把一个工具映射到策略档位；映射不到返回 null（= 恒 ask）。
 *
 * ## 为什么用能力证明而不是工具名白名单
 *
 * `tool-policy.ts` 的 `decideGate` 已经把"按名字认不认识"换成了
 * "能不能证明只读"。这里必须用同一套判据，否则两层会漂移：
 * 比如某个 MCP 工具改名叫 `read`，白名单会放行它，能力证明不会。
 *
 * 具体条件：
 *   · external            —— 调用方已判定为会话外路径（优先级最高）
 *   · read   : readonly 且不出网          （read/ls/grep/find）
 *   · write  : destructive 且路径已隔离   （write/edit，破坏面在会话内）
 *   · exec   : destructive 且出网且**内置**（bash/powershell）
 *   · null   : 其余全部 —— additive、只读但出网(fetch)、
 *              MCP/自定义的破坏性工具（没有隔离证明）
 *
 * exec 必须限定 `source === "builtin"`：MCP 的 destructive 工具即使
 * 自己声明了 `openWorldHint`，也不该被当成"用户认识的 shell"。
 * 让 exec 档放行一个来历不明的服务器工具，等于把最宽的那档开给陌生人。
 */
export function classifyByPolicy(
  tool: ClassifiedTool,
  external: boolean,
): PolicyClass | null {
  if (external) return "external";
  if (tool.capability === "readonly" && !tool.openWorld) return "read";
  if (tool.capability === "destructive" && tool.isolated && !tool.openWorld) return "write";
  if (tool.capability === "destructive" && tool.openWorld && tool.source === "builtin") return "exec";
  return null;
}

export interface PolicyHookInput {
  tool: ClassifiedTool;
  /** 会话外路径（由 path-guard 判定为 approval 时传 true）。 */
  external?: boolean;
  policy: SessionPolicy;
  /** 用户是否已在本会话亲手点过「总是允许」（只有人能产生它）。 */
  sessionAllowed?: boolean;
}

export type HookVerdict = {
  action: PermissionLevel;
  /** 命中的档位；null 表示"证明不了，恒 ask"。 */
  cls: PolicyClass | null;
  /** 给用户/模型看的理由（会进 trace）。 */
  reason: string;
};

/**
 * 同步裁决（纯函数，门禁直接测它）。
 *
 * 顺序：
 *   1. 会话内已授权 → allow（这是用户的显式决定，优先于策略）
 *   2. 映射不到档位 → ask
 *   3. external → 恒 ask（规则 1）
 *   4. 查策略档位
 */
export function decidePolicy(input: PolicyHookInput): HookVerdict {
  const { tool, policy, sessionAllowed } = input;
  const external = input.external === true;

  if (sessionAllowed) {
    return { action: "allow", cls: classifyByPolicy(tool, external), reason: "本会话已由用户授权该工具" };
  }

  const cls = classifyByPolicy(tool, external);
  if (cls === null) {
    return { action: "ask", cls: null, reason: "无法证明只读或已在会话内隔离，需人工确认" };
  }

  if (cls === "external") {
    return { action: "ask", cls, reason: "会话外路径不由策略放行，必须人工确认" };
  }

  const level = policy[cls];
  return {
    action: level,
    cls,
    reason:
      level === "allow"
        ? `会话策略放行（${cls}）：本次执行，不产生永久授权`
        : level === "deny"
          ? `会话策略拒绝（${cls}）：${tool.name} 被策略层拦下`
          : `会话策略要求询问（${cls}）`,
  };
}

/**
 * 异步 hook —— 准入链路上被 await 的那一环。
 *
 * 现在内部只是同步裁决，为什么还要 async：
 *   · `tool_call` handler 本身是 async，await 一个 Promise 不增加成本；
 *   · 将来接"外部裁决器"（手机确认 / webhook / 审批服务）时，
 *     签名不用改，调用方也不用改 —— 只是这里多一个 await；
 *   · 超时语义现在就得以成立（`timeoutMs` 到点 → ask，不是 allow）。
 *
 * **任何异常都退化成 ask**（规则 4）：hook 崩了不等于风险消失。
 */
export async function runPolicyHook(
  input: PolicyHookInput,
  opts: { timeoutMs?: number } = {},
): Promise<HookVerdict> {
  const fallback: HookVerdict = { action: "ask", cls: null, reason: "策略 hook 未给出结论，退回人工确认" };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const verdict = Promise.resolve().then(() => decidePolicy(input));
    if (!opts.timeoutMs || opts.timeoutMs <= 0) return await verdict;

    /**
     * 超时**必须**退化成 ask。若退化成 allow，hook 的性能问题
     * 会静默变成权限放宽 —— 安全件的降级方向只能是更严。
     */
    const timeout = new Promise<HookVerdict>((resolve) => {
      timer = setTimeout(() => resolve({ ...fallback, reason: "策略 hook 超时，退回人工确认" }), opts.timeoutMs);
    });
    return await Promise.race([verdict, timeout]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 一句话摘要（快照/日志用）。 */
export function policySummary(policy: SessionPolicy): string {
  const label: Record<PermissionLevel, string> = { allow: "放行", ask: "询问", deny: "拒绝" };
  return POLICY_CLASSES.map((k) => `${k}:${label[policy[k]]}`).join(" ");
}
