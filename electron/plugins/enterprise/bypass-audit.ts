/**
 * 绕过检测（Bypass Detection）—— 借鉴 Cerebro harness bypass_detection.go。
 *
 * ## 原实现的核心模式
 *
 * 不是"拦"，而是**审计**：一张声明式规则表，每条规则说明
 * 「这个动作本该有什么证据，缺了就算绕过」，并给出 severity 与修复提示。
 * 这样隔离方案才**可验证** —— 能拿出"本期有 0 条绕过"的证据，
 * 而不是只能说"我写了守卫"。
 *
 * ## 桌面版的真实绕过面（逐条核对代码得出，不是套用 Cerebro 的业务规则）
 *
 * Cerebro 的规则是给智能体生命周期用的（rollout/promote/active），
 * 桌面版没有那些动作。这里换成**隔离方案自身的绕过面**：
 *
 *   1. bash / powershell 不在 PATH_TOOLS 里 → 路径守卫完全不管它们。
 *      部分信任下靠「审批」兜底，但用户点「总是允许」后就**永久放开**
 *      该工具 → 后续任何命令都不再审批。这是一条真实存在的口子，
 *      而且发生时没有任何记录。
 *
 *   2. 只读工具能读到会话目录外吗？`decidePath` 对越界是 block，
 *      但如果模型不传 `path`（grep/find 默认 cwd）就 pass —— 正常；
 *      可一旦模型传了绝对路径且恰好**在**会话目录内，也 pass。
 *      这条不算绕过，跳过。
 *
 *   3. `fetch` 能访问内网吗？web-tools 里有 isBlockedHost 拦截
 *      localhost/私有网段。但**只拦 hostname 字面量** ——
 *      `http://127.0.0.1.nip.io` 这类解析到内网的域名能过。
 *      这是真实的 DNS 重绑定类绕过。
 *
 *   4. 审批超时被算作"拒绝"，但如果同一批次里并发三条命令、
 *      只点了其中一条的允许，其余会因为超时被拒 —— 这是正确行为，
 *      但用户可能误以为"都放行了"。需要记录"部分放行"这个事实。
 *
 * 结论：桌面版真正需要审计的是 **1（bash 免审累积）** 与 **3（DNS 绕过）**，
 * 加上"本轮有没有发生任何绕过"的总账。
 */

/** 严重程度（与 Cerebro 一致：critical 必须处理，warning 该留意）。 */
export type Severity = "critical" | "warning" | "info";

export interface BypassFinding {
  /** 规则 ID，稳定可引用（便于回归比对）。 */
  ruleId: string;
  /** 触发该规则的证据描述（人话，可直接展示）。 */
  evidence: string;
  severity: Severity;
  /** 该走哪条路修复。 */
  remediation: string;
}

/** 一次审计的输入：本轮真实发生过的事实。 */
export interface BypassAuditInput {
  /** 本轮被 path-guard 改写/拦截的记录。 */
  pathBlocked: number;
  pathRewritten: number;
  /** 本轮被审批拦下的命令数。 */
  shellBlocked: number;
  /** 本轮通过「总是允许」放开的工具（累积集合）。 */
  alwaysAllowed: string[];
  /** 本轮通过审批执行的命令（说明审批在起作用）。 */
  shellApproved: number;
  /** fetch 的目标域名（用于 DNS 绕过检查）。 */
  fetchHosts: string[];
  /** 当前信任级别。 */
  trust: "partial" | "full";
}

/**
 * 域名是否**看起来**解析到内网（不做真实 DNS 查询）。
 *
 * 为什么不做真实解析：自评/门禁都在事件回调的同步路径附近，
 * 一次 DNS 查询可能卡几百毫秒。而且真正的防护应该在 web-tools 里
 * 做（解析后再校验 IP）；这里只做**审计提示**，帮助发现"模型在试
 * 奇怪的域名"这个行为模式。
 */
const SUSPICIOUS_HOST_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /^127\.\d+\.\d+\.\d+\./i, why: "127.x 网段的变体域名" },
  { re: /(^|\.)localhost\./i, why: "localhost 变体域名" },
  { re: /^10\.\d+\.\d+\.\d+\./i, why: "10.x 私网段的变体域名" },
  { re: /^192\.168\.\d+\.\d+\./i, why: "192.168.x 私网段的变体域名" },
  { re: /(^|\.)internal$/i, why: ".internal 内网后缀" },
  { re: /(^|\.)local$/i, why: ".local 内网后缀" },
  { re: /nip\.io$|sslip\.io$|xip\.io$/i, why: "通配 DNS 服务（可解析到任意 IP）" },
];

/**
 * 执行审计，返回本次发现（空数组 = 没发现绕过）。
 *
 * 设计原则：**宁可少报，不要漏报关键项**。误报会让用户习惯性忽略提示，
 * 那比不报更糟。所以每条规则都必须是"真的做得成绕过"的情形。
 */
export function auditBypass(input: BypassAuditInput): BypassFinding[] {
  const findings: BypassFinding[] = [];

  // ── 规则 1：bash 已通过「总是允许」永久放开 ──
  // 这是最需要暴露的一条：用户点过一次「总是允许」，之后所有命令
  // 都不再审批也不再记录。如果是 partial 信任，这等于隔离失效。
  if (input.trust === "partial" && input.alwaysAllowed.length > 0) {
    findings.push({
      ruleId: "bypass-shell-always-allow",
      evidence:
        `部分信任下已对 ${input.alwaysAllowed.join(" / ")} 选择「总是允许」，` +
        `此后该工具的命令不再逐条审批（本轮已放行 ${input.shellApproved} 条）`,
      severity: "warning",
      remediation:
        "如需恢复逐条审批，切换到其它专家预设或在设置里重置授权。",
    });
  }

  // ── 规则 2：完全信任下路径隔离形同失效 ──
  // full 信任下 bash 不隔离，可以 cd 到任意位置读写。这是**设计如此**，
  // 但用户经常没意识到"完全信任 = 文件隔离也失效了"。
  if (input.trust === "full" && input.shellApproved > 0) {
    findings.push({
      ruleId: "bypass-full-trust-unrestricted",
      evidence:
        `完全信任模式下已执行 ${input.shellApproved} 条命令，` +
        `shell 不受会话目录约束（可读写会话外路径）`,
      severity: "info",
      remediation: "只在自己可信的项目里用完全信任；其他场景切到部分信任。",
    });
  }

  // ── 规则 3：fetch 目标疑似内网（DNS 绕过） ──
  for (const host of input.fetchHosts) {
    const hit = SUSPICIOUS_HOST_PATTERNS.find((p) => p.re.test(host));
    if (hit) {
      findings.push({
        ruleId: "bypass-fetch-internal-host",
        evidence: `fetch 访问了 ${host}（${hit.why}），可能绕过内网拦截`,
        severity: "critical",
        remediation:
          "web-tools 应解析域名后校验真实 IP，而不是只比对 hostname 字面量。",
      });
      break; // 同一类只报一次，避免刷屏
    }
  }

  // ── 规则 4：隔离正在起作用的正向证据 ──
  // 这条不是"绕过"，是**可验证性**：能拿出"拦了几次"的账，
  // 才证明守卫真的在工作而不是空跑。severity 用 info，只做记录。
  if (input.pathBlocked > 0 || input.shellBlocked > 0) {
    findings.push({
      ruleId: "guard-active",
      evidence:
        `本轮隔离生效：路径拦截 ${input.pathBlocked} 次、` +
        `命令拦截 ${input.shellBlocked} 次、路径改写 ${input.pathRewritten} 次`,
      severity: "info",
      remediation: "",
    });
  }

  return findings;
}

/** 只取需要提醒用户的项（info 级不打扰）。 */
export function actionableFindings(findings: BypassFinding[]): BypassFinding[] {
  return findings.filter((f) => f.severity !== "info");
}
