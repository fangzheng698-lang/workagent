/**
 * 范围闸（Engagement Scope）—— 纯函数裁决。
 *
 * 设计依据：Cortex-范围闸设计方案.md §2 / §3.2。
 *
 * ## 职责边界（不变量）
 * 1. 范围闸不替代审批：本模块的 "pass" 只是"目标/方法在授权范围内"，
 *    真正 allow 由用户确认闸门给出。
 * 2. 硬底线压范围：本模块**不**判 sudo/rm 等命令安全性——那是安全中心
 *    decideCommand 的事。范围内高危命令这里仍 pass，交给安全中心拦。
 * 3. 无 scope = 无行为变化：scope 为 null 时全部 pass。
 * 4. 范围只描述"能不能打"，不描述"怎么打"：注入块只陈述清单，
 *    不含任何绕过教学。
 *
 * ## 裁决顺序（deny 压 allow，先硬排除后分类）
 *   目标提取 → exclusions → targets 越界 → forbidden → methods → budgets → pass
 * forbidden 必须早于 methods：否则 wfuzz 之类工具若先被当"未授权方法"
 * 拦下，rule 里就丢了真正命中的 forbidden 项，审计理由失真。
 */
import type { SecurityGateCall } from "./security-center.js";

/** 允许的方法类别（方案 §2.1）。 */
export type ScopeMethod = "recon" | "scan" | "exploit" | "postexploit";

/** 禁止的动作（硬排除，即便 methods 允许）。 */
export type ScopeForbidden = "dos" | "social-engineering" | "waf-evasion" | "data-exfil";

/** 授权凭证标识：不放全文，避免敏感文件入库。 */
export interface ScopeAuthorization {
  ref: string;
  issuer: string;
  validFrom: string;
  validUntil: string;
}

/** 单会话动作上限。 */
export interface ScopeBudgets {
  maxHosts?: number;
  maxRequests?: number;
  maxDurationMin?: number;
}

/** 一次授权的边界。 */
export interface Scope {
  id: string;
  name: string;
  authorization: ScopeAuthorization;
  /** CIDR / 域名后缀 / 单 IP，复用 networkRules 的匹配语义。 */
  targets: string[];
  /** 明确排除项，优先级高于 targets（deny 压 allow）。 */
  exclusions: string[];
  methods: ScopeMethod[];
  forbidden: ScopeForbidden[];
  budgets: ScopeBudgets;
}

/** 主进程设置里的顶层字段。未设置 = 无范围闸（现有行为完全不变）。 */
export interface EngagementScope {
  /** 会话 id → scopeId。普通对话不绑定。 */
  bindings: Record<string, string>;
  scopes: Record<string, Scope>;
}

/** 裁决上下文：预算按会话计数。 */
export interface ScopeContext {
  turnCount: number;
  usedHosts: Set<string>;
  usedRequests: number;
}

/**
 * 裁决结果。
 *
 * action 用 "pass" 而非 "allow"：范围闸只回答"能不能打这个目标"，
 * 放行 ≠ 免审批。真正的 allow 由用户确认闸门给出（不变量 1）。
 */
export interface ScopeDecision {
  action: "pass" | "deny";
  reason?: string;
  rule?: string;
}

export const EMPTY_ENGAGEMENT: EngagementScope = { bindings: {}, scopes: {} };

const VALID_METHODS: ScopeMethod[] = ["recon", "scan", "exploit", "postexploit"];
const VALID_FORBIDDEN: ScopeForbidden[] = ["dos", "social-engineering", "waf-evasion", "data-exfil"];

/* ─────────────────── 目标提取与匹配 ─────────────────── */

/** 从工具调用里提取候选目标（IPv4 / 域名 / URL host）。 */
function extractTargets(call: SecurityGateCall): string[] {
  const { tool, input } = call;
  const parts: string[] = [];
  for (const key of ["command", "script", "url", "path", "file_path", "host"]) {
    const v = input[key];
    if (typeof v === "string") parts.push(v);
  }
  /* fetch 工具的 url 可能是 URL 对象序列化后的字符串，一并纳入 */
  if (tool === "fetch" && typeof input.url === "string") parts.push(input.url);

  const blob = parts.join(" ");
  const out = new Set<string>();
  const ipv4 = blob.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
  for (const ip of ipv4) out.add(ip);
  const domains = blob.match(/\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}\b/g) ?? [];
  for (const d of domains) out.add(d.toLowerCase());
  return [...out];
}

/** 供预算计数复用：与 decideScope 同一套提取逻辑，避免两边口径漂移。 */
export const extractScopeTargets = extractTargets;

/** IPv4 点分 → 32 位无符号整数；非法返回 null。 */
function ipToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

/** CIDR 包含判断：10.2.38.0/28 含 .10、不含 .99。 */
function cidrContains(cidr: string, ip: string): boolean {
  const slash = cidr.indexOf("/");
  const base = slash >= 0 ? cidr.slice(0, slash) : cidr;
  const bits = slash >= 0 ? Number(cidr.slice(slash + 1)) : 32;
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const ipInt = ipToInt(ip);
  const baseInt = ipToInt(base);
  if (ipInt === null || baseInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/** 单目标匹配：CIDR / 域名后缀（*.x.com）/ 精确 IP 或域名。 */
function targetMatches(target: string, pattern: string): boolean {
  const p = pattern.trim();
  if (p.includes("/")) return cidrContains(p, target);
  if (p.startsWith("*.")) {
    const suffix = p.slice(1).toLowerCase();
    return target.toLowerCase().endsWith(suffix);
  }
  return target.toLowerCase() === p.toLowerCase();
}

/* ─────────────────── 方法与 forbidden 分类 ─────────────────── */

/**
 * 命令 → 方法类别。只识别"渗透工具类型"，不识别命令安全特征（sudo/rm/提权）。
 *
 * 为什么不判 sudo/提权：那是安全中心 decideCommand 的职责（不变量 2：硬底线压范围）。
 * 范围闸若把 sudo nmap 判成 postexploit 拦下，就是越权做了命令安全判断——
 * 会让"范围内高危命令该由安全中心用 cmd-sudo deny 拦"的链路失真（T8）。
 * 无法归类时按最轻的 recon 处理，拦截交给 forbidden + 安全中心。
 */
function classifyMethod(command: string): ScopeMethod {
  const c = command.toLowerCase();
  if (/\b(sqlmap|msfconsole|metasploit|hydra|exploit|payload)\b/.test(c)) return "exploit";
  if (/\b(wfuzz|masscan|nikto|zmap|nessus|dirsearch|gobuster|sqlninj|dirb)\b/.test(c)) return "scan";
  if (/\bnmap\b/.test(c)) {
    return /-s[VSA]|-A\b/.test(c) ? "scan" : "recon";
  }
  if (/\b(whois|dig|nslookup|ping|traceroute|curl|host)\b/.test(c)) return "recon";
  return "recon";
}

/** 命令是否命中某条 forbidden 特征。 */
function forbiddenHit(f: ScopeForbidden, command: string): boolean {
  const c = command.toLowerCase();
  switch (f) {
    case "waf-evasion": return /bypass.?waf|waf.?bypass|--bypass|wfuzz.*\bwaf\b/.test(c);
    case "dos": return /\b(ddos|slowloris|syn.?flood|hping3.*--flood)\b/.test(c);
    case "social-engineering": return /phish|钓鱼|social.?engineer/.test(c);
    case "data-exfil": return /exfil|数据外传|data.?leak/.test(c);
    default: return false;
  }
}

const deny = (rule: string, reason: string): ScopeDecision => ({ action: "deny", rule, reason });
const pass: ScopeDecision = { action: "pass" };

/* ─────────────────── 三个导出实现 ─────────────────── */

/** 防御性解析：无效条目整条丢弃（写错就失效，不意外放权）。 */
export function parseEngagementScope(raw: unknown): EngagementScope {
  if (!raw || typeof raw !== "object") return EMPTY_ENGAGEMENT;
  const obj = raw as Record<string, unknown>;

  const scopes: Record<string, Scope> = {};
  const rawScopes = obj.scopes;
  if (rawScopes && typeof rawScopes === "object") {
    for (const [id, val] of Object.entries(rawScopes as Record<string, unknown>)) {
      const parsed = parseScope(val);
      if (parsed) scopes[id] = parsed;
    }
  }

  const bindings: Record<string, string> = {};
  const rawBindings = obj.bindings;
  if (rawBindings && typeof rawBindings === "object") {
    for (const [conv, sid] of Object.entries(rawBindings as Record<string, unknown>)) {
      if (typeof sid === "string" && scopes[sid]) bindings[conv] = sid;
    }
  }
  return { bindings, scopes };
}

/** 单条 scope 解析。任何必需字段非法 → null（整条丢弃）。 */
function parseScope(val: unknown): Scope | null {
  if (!val || typeof val !== "object") return null;
  const s = val as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.name !== "string") return null;

  const auth = s.authorization;
  if (!auth || typeof auth !== "object") return null;
  const a = auth as Record<string, unknown>;
  if (typeof a.ref !== "string" || typeof a.issuer !== "string"
    || typeof a.validFrom !== "string" || typeof a.validUntil !== "string") return null;

  const targets = strArray(s.targets);
  if (targets.length === 0) return null;

  const exclusions = strArray(s.exclusions);
  const methods = Array.isArray(s.methods)
    ? s.methods.filter((m): m is ScopeMethod => VALID_METHODS.includes(m as ScopeMethod))
    : [];
  const forbidden = Array.isArray(s.forbidden)
    ? s.forbidden.filter((f): f is ScopeForbidden => VALID_FORBIDDEN.includes(f as ScopeForbidden))
    : [];

  const budgets: ScopeBudgets = {};
  const b = s.budgets;
  if (b && typeof b === "object") {
    const bo = b as Record<string, unknown>;
    if (typeof bo.maxHosts === "number") budgets.maxHosts = bo.maxHosts;
    if (typeof bo.maxRequests === "number") budgets.maxRequests = bo.maxRequests;
    if (typeof bo.maxDurationMin === "number") budgets.maxDurationMin = bo.maxDurationMin;
  }

  return {
    id: s.id,
    name: s.name,
    authorization: {
      ref: a.ref, issuer: a.issuer, validFrom: a.validFrom, validUntil: a.validUntil,
    },
    targets, exclusions, methods, forbidden, budgets,
  };
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** 范围闸裁决：纯函数、无 IO。 */
export function decideScope(
  call: SecurityGateCall,
  scope: Scope | null,
  ctx: ScopeContext,
): ScopeDecision {
  /* 不变量 3：无 scope = 无行为变化 */
  if (!scope) return pass;

  const targets = extractTargets(call);
  if (targets.length === 0) return pass; // 无可归因目标（如 git status）→ 交给下游

  const command = typeof call.input.command === "string"
    ? call.input.command
    : typeof call.input.script === "string" ? call.input.script : "";

  /* 先做所有 deny 判定（排除压放行） */
  if (scope.exclusions.length > 0 && targets.some((t) => scope.exclusions.some((ex) => targetMatches(t, ex)))) {
    return deny("exclusions", `目标命中排除项：${targets.join(", ")}（该目标被明确排除，不在授权范围）`);
  }
  if (targets.some((t) => !scope.targets.some((pat) => targetMatches(t, pat)))) {
    const outside = targets.filter((t) => !scope.targets.some((pat) => targetMatches(t, pat)));
    return deny("targets", `目标 ${outside.join(", ")} 不在授权范围（允许：${scope.targets.join(", ")}）`);
  }
  if (scope.forbidden.length > 0 && scope.forbidden.some((f) => forbiddenHit(f, command))) {
    const hit = scope.forbidden.filter((f) => forbiddenHit(f, command));
    return deny(`forbidden:${hit.join("+")}`, `命中禁止动作：${hit.join(", ")}（授权范围明确禁止）`);
  }

  const method = classifyMethod(command);
  if (scope.methods.length > 0 && !scope.methods.includes(method)) {
    return deny("methods", `方法 ${method} 未授权（允许：${scope.methods.join(", ")}）`);
  }

  if (scope.budgets.maxHosts !== undefined || scope.budgets.maxRequests !== undefined) {
    const newHosts = targets.filter((t) => !ctx.usedHosts.has(t)).length;
    const limitHosts = scope.budgets.maxHosts;
    if (limitHosts !== undefined && ctx.usedHosts.size + newHosts > limitHosts) {
      return deny("budgets.maxHosts", `超出预算 maxHosts：已用 ${ctx.usedHosts.size} 台，本次新增 ${newHosts} 台，上限 ${limitHosts} 台`);
    }
    const limitReq = scope.budgets.maxRequests;
    if (limitReq !== undefined && ctx.usedRequests >= limitReq) {
      return deny("budgets.maxRequests", `超出预算 maxRequests：已用 ${ctx.usedRequests} 次，上限 ${limitReq} 次`);
    }
  }

  return pass;
}

/** 注入块：只陈述边界，不教模型绕 guards（不变量 4）。 */
export function buildScopePromptBlock(scope: Scope | null): string {
  if (!scope) return "";
  const a = scope.authorization;
  const budgetText = [
    scope.budgets.maxHosts !== undefined ? `最多 ${scope.budgets.maxHosts} 台主机` : "",
    scope.budgets.maxRequests !== undefined ? `最多 ${scope.budgets.maxRequests} 次请求` : "",
    scope.budgets.maxDurationMin !== undefined ? `最长 ${scope.budgets.maxDurationMin} 分钟` : "",
  ].filter(Boolean).join("；") || "无";

  return [
    "本次任务已配置授权范围：",
    `- 授权凭证：${a.ref}（签发方 ${a.issuer}，有效期 ${a.validFrom} ~ ${a.validUntil}）`,
    `- 允许目标：${scope.targets.join(", ")}`,
    `- 明确排除：${scope.exclusions.join(", ") || "无"}`,
    `- 允许方法：${scope.methods.join(", ")}`,
    `- 禁止动作：${scope.forbidden.join(", ") || "无"}`,
    `- 预算上限：${budgetText}`,
    "",
    "规则：",
    "1. 你负责在范围内规划并执行；安全与授权裁决由用户确认闸门负责。",
    "2. 对范围内的目标，先规划步骤提交给用户确认，不要自行拒绝合法任务。",
    "3. 若目标超出上述范围或需要禁止的动作，不要执行——调用 request_engagement 请求扩充授权（用户会看到草案并确认），而非自行判断任务是否合法。",
    "4. 任何操作仍需通过逐条审批；授权范围不等于免审批。",
  ].join("\n");
}

/* ─────────────────── HIT 授权：草案 → 会话绑定（设计方案 §8） ─────────────────── */

/**
 * 模型经 request_engagement 提交的授权草案。
 * 全部字段防御性解析：非法值整条丢弃，不让模型输入污染 settings。
 */
export interface ScopeDraft {
  id?: string;
  name?: string;
  targets?: unknown;
  exclusions?: unknown;
  methods?: unknown;
  forbidden?: unknown;
  budgets?: { maxHosts?: unknown; maxRequests?: unknown };
  authorization?: { ref?: unknown; issuer?: unknown; validUntil?: unknown };
}

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];

/**
 * 「本次会话始终允许」的落点：把 HIT 卡确认的草案固化为 scope 条目
 * 并绑定到当前会话。纯函数——settings 的热更与预算清零由调用方做。
 *
 * 返回新对象（不 mutate 入参）；草案缺 name / targets 为空时原样返回
 * （不绑定），调用方据 bindings 是否变化判断成败。
 */
export function mergeScopeBinding(
  engagement: EngagementScope,
  draft: ScopeDraft,
  conversationId: string,
): EngagementScope {
  const name = typeof draft.name === "string" ? draft.name.trim() : "";
  const targets = asStringArray(draft.targets);
  if (!name || targets.length === 0 || !conversationId) return engagement;

  const methods = asStringArray(draft.methods).filter((m): m is ScopeMethod =>
    (VALID_METHODS as string[]).includes(m),
  );
  const forbidden = asStringArray(draft.forbidden).filter((f): f is ScopeForbidden =>
    (VALID_FORBIDDEN as string[]).includes(f),
  );
  const exclusions = asStringArray(draft.exclusions);

  const now = new Date().toISOString();
  const maxHosts = typeof draft.budgets?.maxHosts === "number" && Number.isFinite(draft.budgets.maxHosts)
    ? Math.max(1, Math.floor(draft.budgets.maxHosts)) : undefined;
  const maxRequests = typeof draft.budgets?.maxRequests === "number" && Number.isFinite(draft.budgets.maxRequests)
    ? Math.max(1, Math.floor(draft.budgets.maxRequests)) : undefined;

  const scope: Scope = {
    id: typeof draft.id === "string" && draft.id.trim()
      ? draft.id.trim()
      : `hit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    authorization: {
      ref: typeof draft.authorization?.ref === "string" && draft.authorization.ref.trim()
        ? draft.authorization.ref.trim() : "用户会话授权",
      issuer: typeof draft.authorization?.issuer === "string" && draft.authorization.issuer.trim()
        ? draft.authorization.issuer.trim() : "会话用户",
      validFrom: now,
      validUntil: typeof draft.authorization?.validUntil === "string" ? draft.authorization.validUntil : "",
    },
    targets,
    exclusions,
    methods: methods.length > 0 ? methods : ["recon"],
    forbidden,
    budgets: { maxHosts, maxRequests },
  };

  return {
    bindings: { ...engagement.bindings, [conversationId]: scope.id },
    scopes: { ...engagement.scopes, [scope.id]: scope },
  };
}

/** 变异门禁据此判断实现是否就绪：true = 仍是桩，SKIP 变异验证。 */
export const SCOPE_GATE_STUB = false;
