/**
 * 完成门禁（Completion Gate）—— 借鉴 Cerebro harness completion_gate.go。
 *
 * ## 解决什么问题
 *
 * 桌面版现在"完成"是个空概念：模型说完就算了。但不同任务的完成标准
 * 天差地别 —— 回答一个知识问题，说完即完成；改代码，必须有工具执行
 * 成功作为证据；做高风险操作，还得有明确的证据链。
 *
 * Cerebro 的做法是给任务分类，不同类用不同验收策略：
 *   informational        → 不验证（说完就对）
 *   low_risk_operational → 采样验证（记录但放行）
 *   high_risk_operational→ 全量验证（工具失败/缺证据都算没过）
 *   multi_step           → 全量验证
 *
 * ## 桌面版的差异（重要，不是照搬）
 *
 * Cerebro 的门禁**阻断**状态迁移（不许标 completed）。桌面版不能这样：
 * 用户要的是"知道有没有问题"，不是"被拒绝看到答复"。所以这里是
 * **诊断式门禁** —— 只产出结论与失败项，不阻断任何东西。
 * 这比"阻断"更有用：用户能看到"这次改了 3 个文件但测试没跑"，
 * 自己决定要不要追问。
 */

/** 任务类型（与 Cerebro 的 TaskClass 对齐）。 */
export type TaskClass =
  | "informational"
  | "low_risk_operational"
  | "high_risk_operational"
  | "multi_step";

/** 验证结论（与 Cerebro 的 VerificationDecision 对齐）。 */
export type VerificationDecision = "pass" | "fail" | "skip" | "unverified";

export interface GateInput {
  taskClass: TaskClass;
  /** 本轮工具调用记录（含成功与否）。 */
  toolCalls: Array<{ tool: string; ok: boolean }>;
  /** 本轮最终答复。 */
  answer: string;
  /**
   * 自评结论。只用于展示，不参与判定。
   * 把它写进失败项会把「疑似笔误」带进下一轮提示。
   */
  selfReview: { confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[] } | null;
  /** 是否被用户中止。 */
  aborted: boolean;
  /**
   * 本轮写过的路径，以及对应验证命令的真实退出码。
   * 缺这一项时，写过文件仍按「工具成功」放行——那是旧判据，调用方必须显式传入。
   */
  edits?: Array<{ path: string; check: MappedCheck | null }>;
}

/** 一条路径映射到的验证命令，以及宿主已经拿到的退出码。 */
export interface MappedCheck {
  command: string;
  /** null = 命令没跑起来（超时、拒绝、工作区不可用），不是未达标。 */
  exitCode: number | null;
  errored: boolean;
}

export interface GateResult {
  decision: VerificationDecision;
  /** 人话形式的失败项，直接可展示。 */
  failures: string[];
  /** 命中的策略说明，便于用户理解为什么这样判。 */
  reason: string;
}

/** 写类工具：动过文件就应该有验证证据。 */
const WRITE_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

/**
 * 推断任务类型。
 *
 * 为什么靠工具调用推断而不是让模型自报：模型自报分类会偏乐观
 * （什么都说 informational 就不用被检查了）。用**实际发生了什么**
 * 来分类更诚实 —— 调了写工具就是 operational，一个工具没调就是
 * 纯问答。这是可观测的行为，不是自我声称。
 */
export function inferTaskClass(toolCalls: Array<{ tool: string; ok: boolean }>): TaskClass {
  if (toolCalls.length === 0) return "informational";

  const writeHits = toolCalls.filter((c) => WRITE_TOOLS.has(c.tool)).length;
  const okCount = toolCalls.filter((c) => c.ok).length;
  const failCount = toolCalls.length - okCount;

  // 动过写类工具 + 有多次调用 → 多步操作
  if (writeHits > 0 && toolCalls.length >= 3) return "multi_step";
  // 动过写类工具（改文件/跑命令）→ 高风险操作
  if (writeHits > 0) return "high_risk_operational";
  // 只读工具 → 低风险操作
  if (failCount > 0) return "low_risk_operational";
  return "low_risk_operational";
}

/**
 * 判定完成质量。
 *
 * 与 Cerebro 的对应关系：
 *   · governed（high_risk / multi_step）→ 全量验证
 *   · 其余 → skip（放行，但记录）
 * 新增两条桌面版特有的判定：
 *   · 工具**全部失败**却没说明 → 明显没做成
 *   · 动过写工具但一条成功都没有 → 无证据
 */
export function checkCompletionGate(input: GateInput): GateResult {
  const { taskClass, toolCalls, answer, selfReview, aborted } = input;

  // 被中止：不是"完成"，不判完成质量（前端另有一条中止提示）
  if (aborted) {
    return { decision: "skip", failures: [], reason: "本轮被中止，不做完成判定" };
  }

  const governed = taskClass === "high_risk_operational" || taskClass === "multi_step";
  if (!governed) {
    return {
      decision: "skip",
      failures: [],
      reason: taskClass === "informational" ? "纯问答，无需完成证据" : "低风险操作，放行",
    };
  }

  const failures: string[] = [];
  const okCount = toolCalls.filter((c) => c.ok).length;
  const failCount = toolCalls.length - okCount;
  const writeTools = toolCalls.filter((c) => WRITE_TOOLS.has(c.tool));

  // 1) 所有工具都失败 → 基本可以确定没做成
  if (toolCalls.length > 0 && okCount === 0) {
    failures.push(`全部 ${failCount} 次工具调用都失败，没有产生任何实际结果`);
  } else if (failCount > 0) {
    failures.push(`${failCount} 次工具调用失败（共 ${toolCalls.length} 次）`);
  }

  // 2) 动过写类工具但一次都没成功 → 缺证据
  if (writeTools.length > 0 && !writeTools.some((c) => c.ok)) {
    failures.push("尝试过修改文件或执行命令，但没有一次成功 —— 改动可能未落地");
  }

  // 3) 写过文件必须有对应验证。工具成功不是证据。
  // 自评不进这里：它会把正常表述判成疑似笔误，再被下一轮当成失败。
  void selfReview;
  const editVerdict = verdictForEdits(input.edits);
  if (editVerdict.decision === "unverified" || editVerdict.decision === "fail") {
    return editVerdict;
  }

  // 4) 答复空但执行了操作 → 只做事没交代
  if (!answer.trim() && toolCalls.length > 0) {
    failures.push("执行了操作但没有给出任何说明");
  }

  if (failures.length > 0) {
    return {
      decision: "fail",
      failures,
      reason: taskClass === "multi_step" ? "多步任务需全量验证" : "写操作需有执行证据",
    };
  }
  if (editVerdict.decision === "pass" && input.edits && input.edits.length > 0) {
    return {
      decision: "pass",
      failures: [],
      reason: `${input.edits.length} 个改动文件的对应验证都已通过`,
    };
  }
  return {
    decision: "pass",
    failures: [],
    reason: `${toolCalls.length} 次工具调用全部成功，证据充分`,
  };
}

/**
 * 写过文件时，完成只看对应命令的退出码。
 *
 * 没映射、命令没跑起来，都是 unverified，不是 fail。
 * fail 只留给命令跑完且退出码不是 0。两者都不得变成 pass。
 */
export function verdictForEdits(
  edits: Array<{ path: string; check: MappedCheck | null }> | undefined,
): GateResult {
  if (!edits || edits.length === 0) {
    return { decision: "skip", failures: [], reason: "本轮没有改动文件" };
  }
  const failures: string[] = [];
  let unverified = 0;
  for (const edit of edits) {
    if (!edit.check) {
      unverified++;
      failures.push(`${edit.path} 没有对应验证命令`);
      continue;
    }
    if (edit.check.errored || edit.check.exitCode === null) {
      unverified++;
      failures.push(`${edit.path} 的验证命令没有跑起来：${edit.check.command}`);
      continue;
    }
    if (edit.check.exitCode !== 0) {
      failures.push(`${edit.path} 的验证未通过（退出码 ${edit.check.exitCode}）：${edit.check.command}`);
    }
  }
  if (failures.some((f) => f.includes("验证未通过"))) {
    return { decision: "fail", failures, reason: "对应验证命令未通过" };
  }
  if (unverified > 0) {
    return { decision: "unverified", failures, reason: "改动文件缺少可执行的对应验证" };
  }
  return { decision: "pass", failures: [], reason: "对应验证已通过" };
}

export interface VerifyMap {
  rules: Array<{ prefix: string; command: string }>;
}

/** 超限或不是对象时整份拒绝。半张映射比没有映射更危险。 */
export const MAX_VERIFY_MAP_BYTES = 8 * 1024;

export function parseVerifyMap(raw: string): { ok: true; map: VerifyMap } | { ok: false; reason: string } {
  const text = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, reason: "空映射" };
  if (Buffer.byteLength(text, "utf8") > MAX_VERIFY_MAP_BYTES) {
    return { ok: false, reason: `超过 ${MAX_VERIFY_MAP_BYTES} 字节` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "不是 JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "映射必须是对象" };
  }
  const rulesRaw = (parsed as { rules?: unknown }).rules;
  if (!Array.isArray(rulesRaw)) return { ok: false, reason: "缺少 rules 数组" };
  const rules: VerifyMap["rules"] = [];
  for (const item of rulesRaw) {
    if (!item || typeof item !== "object") return { ok: false, reason: "规则不是对象" };
    const prefix = String((item as { prefix?: unknown }).prefix ?? "");
    const command = String((item as { command?: unknown }).command ?? "").trim();
    if (!prefix || prefix.includes("..") || pathIsAbsolute(prefix)) {
      return { ok: false, reason: "路径前缀必须是仓内相对路径" };
    }
    if (!command || command.includes("\0")) return { ok: false, reason: "命令为空或含非法字符" };
    rules.push({ prefix, command });
  }
  return { ok: true, map: { rules } };
}

function pathIsAbsolute(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * 最长前缀命中。没有命中返回 null，调用方必须标 unverified，不能当成不用验证。
 */
export function matchVerifyRule(filePath: string, map: VerifyMap): { prefix: string; command: string } | null {
  const rel = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const hits = map.rules.filter((r) => {
    const prefix = r.prefix.replace(/\\/g, "/").replace(/\/$/, "");
    return rel === prefix || rel.startsWith(`${prefix}/`);
  });
  if (hits.length === 0) return null;
  hits.sort((a, b) => b.prefix.length - a.prefix.length);
  return hits[0];
}
