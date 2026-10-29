/**
 * 会话自治度策略（Permission Layer）。
 *
 * ## 解决什么
 *
 * 后端已经有一套真正的门控（classifyTool + decideGate + fail-closed），
 * 前端有审批卡（允许本次 / 总是允许 / 拒绝）。缺的是**策略**：
 *
 *   用户没法在跑之前说"这个会话里，读自动放行、写要问、bash 直接拒"。
 *
 * 于是只有两个极端：完全信任（全放行）或部分信任（逐次点卡）。
 * 安全性和效率还是被绑在一起。
 *
 * ## 策略层的形状（对齐 PI-Desktop）
 *
 *   Agent → Tool Request → Permission Layer → Allow / Ask / Deny → Execution
 *
 * 本模块就是 Permission Layer 的**决策部分**：给定请求和会话策略，
 * 输出三选一。执行仍在后端（那里有真正的阻断与 trace）。
 *
 * ## 三条不可让的规则
 *
 * 1. **不认识的工具一律问**。MCP/自定义工具声明不了能力，就按最坏
 *    打算处理——"名字没见过所以放行"是后门，"没见过所以问"才是控制。
 * 2. **没有任何预设自动放行"会话外路径"**。那是用户本机的真实文件，
 *    一次误放的 `rm` 不可逆。要放行只能用户在卡上亲手点。
 * 3. **deny 是策略的输出，不是 UI 的专属**。策略拒绝时用户看不到卡，
 *    但模型的工具结果里会拿到拒绝理由——边界依然可解释。
 */

export type PermissionLevel = "allow" | "ask" | "deny";

/**
 * 风险类。
 *
 * `unknown` 不是凑数：它是"声明不了能力的工具"的归宿，
 * 且**永远映射到 ask**（见 policyLevel）。
 */
export type RiskClass = "read" | "write" | "exec" | "external" | "unknown";

export interface SessionPolicy {
  read: PermissionLevel;
  write: PermissionLevel;
  exec: PermissionLevel;
  external: PermissionLevel;
}

/** 策略里可配置的四档（不含 unknown——它恒为 ask）。 */
export type PolicyClass = "read" | "write" | "exec" | "external";

export const POLICY_CLASSES: PolicyClass[] = ["read", "write", "exec", "external"];

export interface AutonomyPreset {
  id: string;
  label: string;
  hint: string;
  policy: SessionPolicy;
}

/**
 * 四档自治度预设 —— **对外只有这四个名字**。
 *
 * ## 为什么从三档加到四档，且这一档必须叫「仅规划」
 *
 * 原先"计划模式"（`modes.ts` 的 `plan`）声称"不动文件"，但它的 `canMutate`
 * 只活在 UI 文案里 —— 后端零约束（实测：全项目 `canMutate` 只有定义与
 * 一处显示）。于是用户看到"不会修改文件"，实际模型照样能写。
 *
 * 现在把"只读"这件事**下沉成一档策略**，而不是留一个只有文案的空开关：
 *   · 写、执行、会话外全部 `deny`（不是 ask —— 问都不问，直接拒）
 *   · 用户切到这一档时，看到的就是真实生效的约束
 *
 * ## 为什么 external 在所有档位都是 ask
 *
 * 见规则 2。用户真想放行会话外，在审批卡上点「总是允许该目录」——
 * 那是**一次显式的、有范围的**授权，和"这个会话我懒得管了"是两回事。
 * `sanitize` 会强制写回 ask，改存储也绕不过。
 */
export const AUTONOMY_PRESETS: AutonomyPreset[] = [
  {
    id: "plan-only",
    label: "仅规划",
    hint: "只读放行；写、执行、会话外一律拒绝（不是询问）",
    policy: { read: "allow", write: "deny", exec: "deny", external: "ask" },
  },
  {
    id: "cautious",
    label: "逐项确认",
    hint: "只读自动放行；写、执行、会话外都要问",
    policy: { read: "allow", write: "ask", exec: "ask", external: "ask" },
  },
  {
    id: "balanced",
    label: "工作区自主",
    hint: "会话内读写自动放行；执行、会话外要问",
    policy: { read: "allow", write: "allow", exec: "ask", external: "ask" },
  },
  {
    id: "autonomous",
    label: "少问",
    hint: "会话内读、写、执行都放行；会话外仍要问",
    policy: { read: "allow", write: "allow", exec: "allow", external: "ask" },
  },
];

/**
 * 默认档是「逐项确认」，不是预设数组的第一档。
 *
 * 第一档是 plan-only。渲染层若拿它当初始值，再经 setPolicy 下发，
 * 会在读回主进程之前把用户的「询问」覆盖成「拒绝」。
 * 主进程默认也是逐项确认，两边必须同义。
 */
export const DEFAULT_POLICY: SessionPolicy = AUTONOMY_PRESETS[1].policy;

/** shell 类工具名（小写比较）。与后端 gateShell 的 SHELL_TOOLS 同义，前端重复声明是刻意的——renderer 不 import 主进程代码。 */
const SHELL_TOOLS = new Set(["bash", "sh", "zsh", "powershell", "pwsh", "cmd", "shell", "exec", "run"]);

/** 写类工具：改文件内容的。 */
const WRITE_TOOLS = new Set(["write", "edit", "patch", "str_replace", "str_replace_editor", "multiedit", "notebookedit"]);

/** 只读工具：认得出的才放行，认不出的一律进 unknown。 */
const READ_TOOLS = new Set(["read", "ls", "glob", "grep", "find", "cat", "view", "list"]);

/**
 * 给一个审批请求定风险类。
 *
 * 判定顺序有意为之：**external 标志优先于工具名**。一个 write 工具
 * 指向会话外路径时，它是"动用户真实文件"，比"会话内写文件"严重得多，
 * 不能因为工具名叫 write 就降类。
 */
export function classifyRequest(req: { tool: string; target: string; external?: boolean }): RiskClass {
  if (req.external) return "external";
  const t = (req.tool ?? "").toLowerCase();
  if (SHELL_TOOLS.has(t)) return "exec";
  if (WRITE_TOOLS.has(t)) return "write";
  if (READ_TOOLS.has(t)) return "read";
  return "unknown";
}

/**
 * 查某类对应的策略级别。
 *
 * unknown → 恒为 ask（规则 1）。**不查预设表**——预设里没有这一项，
 * 将来有人加预设忘了这档，默认值就是最安全的那个。
 */
export function policyLevel(policy: SessionPolicy, cls: RiskClass): PermissionLevel {
  if (cls === "unknown") return "ask";
  return policy[cls];
}

export type PolicyAction = "allow" | "ask" | "deny";

/**
 * 策略对单个请求的裁决。
 *
 * allow → 映射成后端的 "always"（本会话对该工具放行）：逐次 allow 会让
 * 批量任务每步都走一次 IPC 往返，而 always 正是后端已有的语义。
 */
export function decideFor(policy: SessionPolicy, req: { tool: string; target: string; external?: boolean }): {
  action: PolicyAction;
  level: PermissionLevel;
  cls: RiskClass;
} {
  const cls = classifyRequest(req);
  const level = policyLevel(policy, cls);
  return { action: level, level, cls };
}

const CLASS_LABEL: Record<RiskClass, string> = {
  read: "只读",
  write: "写文件",
  exec: "执行命令",
  external: "会话外路径",
  unknown: "未知工具",
};

export function classLabel(cls: RiskClass): string {
  return CLASS_LABEL[cls];
}

/** 策略的一句话摘要（选择器按钮上显示）。 */
export function policySummary(policy: SessionPolicy): string {
  const parts: string[] = [];
  if (policy.read === "allow") parts.push("读放行");
  else parts.push(`读${LEVEL_LABEL[policy.read]}`);
  if (policy.write !== policy.read) parts.push(`写${LEVEL_LABEL[policy.write]}`);
  if (policy.exec !== policy.write) parts.push(`执行${LEVEL_LABEL[policy.exec]}`);
  parts.push(`会话外${LEVEL_LABEL[policy.external]}`);
  return parts.join(" · ");
}

const LEVEL_LABEL: Record<PermissionLevel, string> = {
  allow: "放行",
  ask: "询问",
  deny: "拒绝",
};

export function levelLabel(level: PermissionLevel): string {
  return LEVEL_LABEL[level];
}

/** 按 id 找预设；找不到返回 undefined（调用方决定兜底，不静默给第一档）。 */
export function presetById(id: string): AutonomyPreset | undefined {
  return AUTONOMY_PRESETS.find((p) => p.id === id);
}

/**
 * 反查当前策略对应哪个预设。
 *
 * 用途：按钮上显示"谨慎/均衡/自主"。用户在某档上微调过单项时返回
 * undefined → UI 显示"自定义"。**不把微调后的策略硬说成某一档**——
 * 那会让用户以为改动没生效。
 */
export function presetOfPolicy(policy: SessionPolicy): AutonomyPreset | undefined {
  return AUTONOMY_PRESETS.find((p) =>
    (["read", "write", "exec", "external"] as const).every((k) => p.policy[k] === policy[k]),
  );
}

/**
 * 规划模式要下发的策略。找不到预设就抛，不允许退回当前档——
 * 退回等于"计划模式又变成只有文案"。
 */
export function planModePolicy(): SessionPolicy {
  const preset = presetById("plan-only");
  if (!preset) throw new Error("缺 plan-only 预设，规划模式没有可下发的闸门");
  return { ...preset.policy };
}

export interface ModePolicyHold {
  /** 进入规划前的会话策略。退出时原样交还，不重置成默认档。 */
  saved: SessionPolicy | null;
}

/**
 * 模式切换时，策略该变成什么。
 *
 * 进入 plan：记住当前策略，返回 plan-only。当前已经是 plan-only 也要记住，
 * 否则退出时分不清"用户本来就选了仅规划"还是"模式临时盖上去的"。
 * 离开 plan：交还记住的那份。没有记住的（例如重开会话时模式不持久），
 * 保持当前策略，不猜一个默认档。
 * 非 plan 之间切换：策略不动。
 *
 * 返回的 policy 是新对象。调用方必须把它交给现有 setPolicy，
 * 不能只改模式文案。
 */
export function policyForModeChange(
  from: string,
  to: string,
  current: SessionPolicy,
  hold: ModePolicyHold,
): { policy: SessionPolicy; hold: ModePolicyHold } {
  if (to === "plan" && from !== "plan") {
    return {
      policy: planModePolicy(),
      hold: { saved: { ...current } },
    };
  }
  if (from === "plan" && to !== "plan") {
    return {
      policy: hold.saved ? { ...hold.saved } : { ...current },
      hold: { saved: null },
    };
  }
  return { policy: { ...current }, hold };
}

/* ── 按会话持久化 ── */

type Store = Pick<Storage, "getItem" | "setItem">;

const policyKey = (convId: string) => `cortex.policy.${convId}`;

const isValidLevel = (v: unknown): v is PermissionLevel =>
  v === "allow" || v === "ask" || v === "deny";

/** 读出来的策略必须四档齐全且合法，缺一项就整体回退默认——半套策略比没有更危险。 */
function sanitize(v: unknown): SessionPolicy | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const out = {} as SessionPolicy;
  for (const k of ["read", "write", "exec", "external"] as const) {
    if (!isValidLevel(o[k])) return null;
    out[k] = o[k];
  }
  /* 规则 2 的兜底：即使存储里被写成 allow，也不认 */
  if (out.external !== "ask") out.external = "ask";
  return out;
}

export function savePolicy(store: Store, convId: string, policy: SessionPolicy): void {
  try {
    store.setItem(policyKey(convId), JSON.stringify(policy));
  } catch {
    /* 配额满就只在内存里留 */
  }
}

export function loadPolicy(store: Store, convId: string): SessionPolicy {
  try {
    const raw = store.getItem(policyKey(convId));
    if (!raw) return DEFAULT_POLICY;
    return sanitize(JSON.parse(raw)) ?? DEFAULT_POLICY;
  } catch {
    return DEFAULT_POLICY;
  }
}
