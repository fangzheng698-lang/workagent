/**
 * Mandate —— 不可变授权对象（借鉴 dsh-superagent 的 Mandate 设计）。
 *
 * ## 它解决什么问题
 *
 * 审批卡一旦点过「允许」，授权就**漂浮在会话上下文里**：模型下次做
 * 一个「看起来差不多」的操作时，靠自己回忆"上次好像批过"。这有两个
 * 后果：
 *   1. 授权会漂移 —— 批了 `git status`，模型推断 `git log` 也行；
 *   2. 无法审计 —— "这次操作是凭什么放行的"答不出证据。
 *
 * Mandate 把一次审批固化成**结构化对象**：
 *
 *   · `basis`  —— 凭什么批的（哪条规则/哪次人工确认/哪个能力证明）；
 *   · `scope`  —— 批了什么（工具 + 模式，复用 approval-rules 的 spec 语法）；
 *   · `policyVersion` —— 批的时候规则表是什么版本。规则表改了，
 *     旧 Mandate 不自动续命 —— 这就是 `revalidate()` 存在的意义。
 *
 * ## 不变量（本模块守住的底线，门禁逐条锁死）
 *
 *   1. Mandate 创建后字段不可变 —— 只能结束（revoke/expired），不能修改。
 *   2. 每次越界敏感操作前必须 `revalidate`：规则表版本变了或 scope 不覆盖
 *      → 拒绝，宁可重新问人。
 *   3. deny 语义永远优先：scope 无论写多宽，`decideByRules` 的 deny
 *      命中即拒（复用 approval-rules 的裁定，不另造一套匹配）。
 *   4. 过期 Mandate 与不存在的 Mandate 同罪 —— 都是"没有授权"。
 *
 * ## 与 approval-rules.ts 的分工
 *
 * approval-rules 回答「**现在**这个操作要不要问」；Mandate 回答
 * 「**那次批过的授权**现在还有效吗」。前者无状态，后者有生命周期。
 * 审批通过时 `issue()`，之后每次同类操作先 `revalidate()` 再放行。
 *
 * 纯逻辑、零依赖、不碰 fs —— 与 approval-rules.ts 同样的约束。
 */

/** 授权依据：凭什么批下来的。 */
export type MandateBasis =
  | { via: "rule"; /** 命中的规则原文。 */ spec: string; scope: "user" | "project" | "local" | "managed" }
  | { via: "human"; /** 人工审批卡的裁决说明（可空）。 */ note?: string }
  | { via: "capability"; /** 能力证明（如 decideGate 通过）的说明。 */ note?: string };

/** 授权范围：复用 approval-rules 的 spec 语法（`bash(git status:*)` 等）。 */
export interface MandateScope {
  /** 工具名（小写）。`*` 表示所有工具。 */
  tool: string;
  /** 模式串；null 表示只按工具名匹配（与 ParsedRule.pattern 同语义）。 */
  pattern: string | null;
  /** 模式是否前缀模式（结尾 `:*` 已去掉）。 */
  prefix: boolean;
}

/** 一次放行的决策记录（audit trail）。 */
export interface MandateDecision {
  at: number;
  /** 放行依据：revalidate 通过。 */
  ok: true;
  mandateId: string;
}

/** revalidate 的否决原因。 */
export type RejectionReason =
  | "no_such_mandate"
  | "revoked"
  | "expired"
  | "policy_changed"
  | "scope_mismatch"
  | "denied_by_rule";

export type RevalidateResult =
  | { ok: true; mandateId: string }
  | { ok: false; reason: RejectionReason; mandateId: string | null };

export interface Mandate {
  id: string;
  basis: MandateBasis;
  scope: MandateScope;
  /** 签发时的规则表版本（内容哈希，由调用方计算注入）。 */
  policyVersion: string;
  /** 签发毫秒时间戳。 */
  issuedAt: number;
  /** 过期毫秒时间戳；null = 不过期（由 revoke 兜底）。 */
  expiresAt: number | null;
}

/** 签发入参 —— 从 approval-rules 的裁定结果直接构造。 */
export interface IssueMandateInput {
  basis: MandateBasis;
  tool: string;
  /** 模式串（与 ParsedRule.pattern / prefix 同语义）。 */
  pattern?: string | null;
  prefix?: boolean;
  policyVersion: string;
  nowMs?: number;
  /** 有效期毫秒；不传 = 不过期。 */
  ttlMs?: number | null;
}

/**
 * Mandate 账本。只增不改：签发、撤销，没有"修改"。
 * 内存态（桌面主进程生命周期内有效）；持久化是下一步，接口先收窄。
 */
export class MandateLedger {
  private readonly mandates = new Map<string, Mandate>();
  private readonly revoked = new Set<string>();
  private readonly decisions: MandateDecision[] = [];
  private readonly clock: () => number;
  private seq = 0;

  constructor(opts: { now?: () => number } = {}) {
    this.clock = opts.now ?? (() => Date.now());
  }

  /**
   * 签发。签名里不带"修改"入口 —— 想改范围就撤销重签，账面干净。
   */
  issue(input: IssueMandateInput): Mandate {
    const nowMs = input.nowMs ?? this.clock();
    const m: Mandate = {
      id: `md-${(++this.seq).toString(36)}-${nowMs.toString(36)}`,
      basis: input.basis,
      scope: {
        tool: input.tool.toLowerCase(),
        pattern: input.pattern ?? null,
        prefix: input.prefix ?? false,
      },
      policyVersion: input.policyVersion,
      issuedAt: nowMs,
      expiresAt: input.ttlMs != null && input.ttlMs > 0 ? nowMs + input.ttlMs : null,
    };
    this.mandates.set(m.id, m);
    return m;
  }

  /** 撤销。幂等：重复撤销同一 id 返回 false。 */
  revoke(id: string): boolean {
    if (!this.mandates.has(id) || this.revoked.has(id)) return false;
    this.revoked.add(id);
    return true;
  }

  /**
   * 复核一次操作是否被某个 Mandate 覆盖。
   *
   * `rules` 与 `decide` 来自 approval-rules —— 本模块不重新发明匹配。
   * 调用方传当前生效的规则表和 `decideByRules` 的结果：
   * deny 命中 → 无论 Mandate 写了什么都拒（不变量 3）。
   */
  revalidate(
    mandateId: string,
    op: { tool: string; value: string | null },
    env: {
      policyVersion: string;
      rulesDenyHit: boolean;
      /** 与 approval-rules 同签名的匹配函数，注入避免依赖方向反转。 */
      scopeMatches: (scope: MandateScope, tool: string, value: string | null) => boolean;
    },
  ): RevalidateResult {
    const verdict = checkMandate(this.mandates.get(mandateId) ?? null, this.revoked.has(mandateId), {
      ...env,
      tool: op.tool,
      value: op.value,
      nowMs: this.clock(),
    });
    if (!verdict.ok) return { ...verdict, mandateId };
    const decision: MandateDecision = { at: this.clock(), ok: true, mandateId };
    this.decisions.push(decision);
    return { ok: true, mandateId };
  }

  get(id: string): Mandate | null {
    return this.mandates.get(id) ?? null;
  }

  /** 是否已撤销。 */
  isRevoked(id: string): boolean {
    return this.revoked.has(id);
  }

  /** 放行记录（审计导出用）。 */
  decisionLog(): readonly MandateDecision[] {
    return this.decisions;
  }

  /** 有效（未撤销未过期）的 Mandate 列表。 */
  live(): Mandate[] {
    const nowMs = this.clock();
    return [...this.mandates.values()].filter(
      (m) => !this.revoked.has(m.id) && (m.expiresAt === null || nowMs < m.expiresAt),
    );
  }
}

/** 一次操作与 Mandate 的对照输入。 */
export interface MandateCheckInput {
  /** 操作的工具名。 */
  tool: string;
  /** 用于匹配的载荷（命令串 / 路径）；没有可匹配值时传 null。 */
  value: string | null;
  /** 当前规则表版本（内容哈希）。 */
  policyVersion: string;
  /** `decideByRules` 的 deny 是否命中 —— deny 恒赢，Mandate 翻不了。 */
  rulesDenyHit: boolean;
  /**
   * scope 匹配函数（注入 `matchesRule` 的粘合版，避免本模块反向依赖
   * 调用方的匹配实现）。
   */
  scopeMatches: (scope: MandateScope, tool: string, value: string | null) => boolean;
  nowMs: number;
}

/**
 * 复核判定的纯函数版本 —— 接线层与账本共用同一份判定。
 *
 * 顺序不可颠倒：不存在 → 撤销 → 过期 → 规则表变更 → deny 命中 → scope 不覆盖。
 * 越靠前的否决越"便宜"，且语义更明确（审计时能直接回答为什么没放行）。
 */
export function checkMandate(
  mandate: Mandate | null,
  revoked: boolean,
  op: MandateCheckInput,
): { ok: true } | { ok: false; reason: RejectionReason } {
  if (!mandate) return { ok: false, reason: "no_such_mandate" };
  if (revoked) return { ok: false, reason: "revoked" };
  if (mandate.expiresAt !== null && op.nowMs >= mandate.expiresAt) {
    return { ok: false, reason: "expired" };
  }
  if (mandate.policyVersion !== op.policyVersion) {
    return { ok: false, reason: "policy_changed" };
  }
  if (op.rulesDenyHit) return { ok: false, reason: "denied_by_rule" };
  if (!op.scopeMatches(mandate.scope, op.tool, op.value)) {
    return { ok: false, reason: "scope_mismatch" };
  }
  return { ok: true };
}

/**
 * Mandate scope 与 approval-rules 匹配语义的粘合函数。
 *
 * 直接复用 `matchesRule` 的判定 —— Mandate 不引入第二套 glob/前缀
 * 语义，否则两套规则迟早漂移。构造一个等价的 ParsedRule 再比。
 */
export function makeScopeMatcher(matches: {
  (rule: import("./approval-rules.js").ParsedRule, tool: string, value: string | null, cwd?: string | null): boolean;
}): (scope: MandateScope, tool: string, value: string | null, cwd?: string | null) => boolean {
  return (scope, tool, value, cwd) => {
    const rule = {
      action: "allow" as const,
      scope: "user" as const,
      tool: scope.tool,
      pattern: scope.pattern,
      prefix: scope.prefix,
      raw: scope.pattern ? `${scope.tool}(${scope.pattern}${scope.prefix ? ":*" : ""})` : scope.tool,
    };
    return matches(rule, tool, value, cwd);
  };
}
