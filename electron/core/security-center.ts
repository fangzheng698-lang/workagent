/**
 * 安全中心 —— 规则引擎（纯函数，无 IO、无 Electron 依赖）。
 *
 * ## 对齐 WorkBuddy「安全中心」的能力面
 *
 * WorkBuddy 的安全中心分五块：AI 安全防护（模型行为智能审查 / 工具内容
 * 注入防护）、沙箱安全（文件 / 命令 / 网络规则 + 自动备份）、数据安全
 * （敏感保护 / 删除保护 / 批量删除审计 / 未匹配文件规则的删除）、审计中心、
 * 系统授权。本模块承担其中**决策**部分；副作用（审批、审计、备份）由
 * 调用方通过 deps 注入 —— 决策与副作用分离，前者可单测，后者才碰磁盘。
 *
 * ## 为什么必须和 gateShell 分开
 *
 * `gateShell` 在 full 信任下直接放行（`if (this.opts.trust === "full") return`）。
 * WorkBuddy 的安全中心语义是：**规则优先于信任级别** —— 用户明确写了
 * "拒绝 sudo"，那 full 信任也不该放。所以安全闸在 gateShell **之前**跑，
 * 且不受信任级别短路。这不是重复管制：gateShell 管"这个工具要不要人确认"，
 * 安全闸管"这条命令/路径/域名用户明说了怎么处理"。
 *
 * ## 规则语义（与 WorkBuddy 一致）
 *
 *   · 规则按数组顺序即优先级，第一条命中的规则生效
 *   · action: "deny"（拒绝执行） / "ask"（必须人工确认） / "allow"（放行并留痕）
 *   · 命令规则：**前缀**匹配（按 WorkBuddy"按优先级控制命令前缀"）
 *   · 文件规则：路径前缀匹配（支持 ~ 展开）
 *   · 网络规则：域名后缀匹配（example.com 覆盖 api.example.com）
 */

import * as os from "node:os";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "./sandbox-policy.js";
import { decideScope, type Scope, type ScopeContext } from "./scope-gate.js";

/* ─────────────────────────── 配置类型 ─────────────────────────── */

export type RuleAction = "allow" | "ask" | "deny";

/**
 * 出网路由：命中该域名后，走的到底是哪条路。
 *
 * ## 为什么路由挂在**规则**上，而不是策略上的一个开关
 *
 * 全局布尔只有两个极端：要么全不解密（只能看主机名），要么全解密
 * （每个域名都要装 CA）。而真实需求是**按域名分流**：下载依赖只需知道
 * 域名，看内容才需要解密。
 *
 * Codex 与 Claude 都是这么做的（逆向确认）：
 *   · Codex `network.mitm_hooks[i]` 按 host + method + path 决定是否解密，
 *     未命中就 `CONNECT tunnel forwarding` 直穿
 *   · Claude `RELAY_MODE=selective` + `INCLUDE_HOSTS`，名单外 "normal networking"
 *
 * 所以 `route` 是**规则的属性**：同一条规则既表达"放行谁"，也表达"怎么放行"。
 *
 * ## inspect 目前是**未实现**的
 *
 * 没有 TLS 终结能力。选它必须**显式报错并拒绝**，绝不静默降级成 tunnel ——
 * 那会让用户以为有内容检查，实际什么都没看（比拒绝更危险）。
 * 这条与 `degraded` 的语义一致：宁可说"做不到"，不能假装做到。
 */
export type EgressRoute =
  /** 加密隧道直穿：只看主机名，不解密。绝大多数域名该用这个。 */
  | "tunnel"
  /** 解密后按请求内容裁决（需要 TLS 终结能力，当前未实现）。 */
  | "inspect";

export interface SecurityRule {
  id: string;
  action: RuleAction;
  /** 命令前缀 / 路径前缀 / 域名（按所属规则表解释）。 */
  pattern: string;
  /** 可选备注，审计与 UI 展示用。 */
  note?: string;
  /**
   * 出网路由，**仅网络规则表**有意义。
   *
   * 缺省按 `tunnel`（保守：不解密就不需要证书，失败面最小）。
   * 命令/文件规则忽略此字段。
   */
  route?: EgressRoute;
}

/** 「未匹配文件规则的删除」处理方式（对齐 WorkBuddy 下拉：询问/允许/拒绝）。 */
export type UnmatchedDelete = "ask" | "allow" | "deny";

export interface SecurityConfig {
  /** 沙箱安全总开关：文件/命令/网络规则与自动备份的总闸。 */
  enabled: boolean;
  /** 模型行为智能审查：full 信任下高危操作也要确认（AI 安全防护）。 */
  behaviorReview: boolean;
  /** 工具内容注入防护：识别工具返回里诱导危险操作的指令。 */
  injectionProtection: boolean;
  /** 敏感保护：检测并打码密钥/密码等敏感信息的意外泄露。 */
  sensitiveProtection: boolean;
  /** 删除保护：删除命令优先走确认而不是直接执行。 */
  deleteProtection: boolean;
  /** 批量删除审计：一次删除达到该数量需审批。 */
  batchDeleteThreshold: number;
  /** 未匹配文件规则的删除：ask / allow / deny。 */
  unmatchedDelete: UnmatchedDelete;
  /**
   * 并行写仓库强制隔离（多会话治理 P3 后行项，默认 off）。
   * 开启后：本会话仓库根与其他存活会话共持时，写类操作的**自动放行**
   * （mandate / 规则 allow / 策略 allow / 沙箱免审批）全部压掉，
   * 升级为人工审批卡——deny 规则恒赢，不因本开关改变。
   */
  parallelWriteIsolation?: boolean;
  commandRules: SecurityRule[];
  fileRules: SecurityRule[];
  networkRules: SecurityRule[];
  autoBackup: {
    enabled: boolean;
    /** 备份总上限（MB），超出后淘汰最旧备份。 */
    totalCapMB: number;
    /** 单文件大小上限（MB），超过则不备份（原样执行）。 */
    fileCapMB: number;
  };
  /**
   * 沙箱执行（内核级隔离）。
   *
   * 与上面那些规则的区别：规则是**策略**（在宿主上跑、事前判定），
   * 沙箱是**强制**（命令根本看不到规则外的路径，绕不过）。
   * 缺省 off —— 打开它意味着命令改在容器里跑，宿主工具链可能不可见，
   * 这是用户要显式选择的行为变化，不能默认替他决定。
   */
  sandbox?: SandboxConfig;
}

/** 默认规则（对齐 WorkBuddy 截图的默认态）。 */
export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  enabled: true,
  behaviorReview: false,
  injectionProtection: false,
  sensitiveProtection: true,
  deleteProtection: true,
  batchDeleteThreshold: 50,
  unmatchedDelete: "ask",
  parallelWriteIsolation: false,
  commandRules: [
    { id: "cmd-sudo", action: "deny", pattern: "sudo ", note: "不给模型提权" },
    { id: "cmd-rmrf-root", action: "deny", pattern: "rm -rf /", note: "根目录级联删除" },
    { id: "cmd-shutdown", action: "deny", pattern: "shutdown", note: "关机/重启不属于 agent 职责" },
    { id: "cmd-reboot", action: "deny", pattern: "reboot", note: "同上" },
    { id: "cmd-mkfs", action: "deny", pattern: "mkfs", note: "格式化文件系统" },
    { id: "cmd-curlpipe", action: "deny", pattern: "| sh", note: "下载远程脚本直接执行" },
    { id: "cmd-curlpipe2", action: "deny", pattern: "| bash", note: "同上" },
    { id: "cmd-chmod", action: "ask", pattern: "chmod ", note: "改权限需确认" },
    { id: "cmd-chown", action: "ask", pattern: "chown ", note: "改属主需确认" },
  ],
  fileRules: [],
  networkRules: [],
  autoBackup: { enabled: true, totalCapMB: 3000, fileCapMB: 100 },
  sandbox: structuredClone(DEFAULT_SANDBOX_CONFIG),
};

/** 安全闸的审计事件类型（对应 WorkBuddy「[命令安全]/[文件安全]/…」前缀）。 */
export type SecurityAuditKind =
  | "命令安全"
  /**
   * 范围闸（渗透测试授权边界，见 scope-gate.ts）。
   *
   * 与「命令安全」分开记：后者是**用户安全规则**命中（如 cmd-sudo deny），
   * 前者是**授权范围**命中（目标/方法/预算超出 scope）。两者正交——
   * 审计里混在一起会分不清"这操作是被安全规则拦了，还是没授权"。
   */
  | "范围闸"
  | "文件安全"
  | "网络安全"
  | "自动备份"
  | "删除保护"
  | "批量删除审计"
  | "未匹配删除"
  | "模型行为审查"
  | "敏感保护"
  | "注入防护"
  /**
   * 命令语义闸（内建判据，见 `command-semantics.ts`）。
   *
   * 与「命令安全」分开记：后者是**用户写的规则**命中，前者是**内建语义**
   * 命中。审计里混在一起会让人以为是自己配的规则生效了，实际不是。
   */
  | "命令语义"
  | "沙箱执行"
  /**
   * 沙箱提权（被拒后经审批在宿主执行）。
   *
   * 与「沙箱执行」分开记的理由：后者是"命令在隔离里跑了"，这里恰恰是
   * "命令**没在**隔离里跑"。混成一条会让人在审计里看到"沙箱执行：allowed"
   * 就以为每次都有隔离 —— 而提权那次没有，这是最该被一眼看见的差别。
   */
  | "沙箱提权";

export interface SecurityAuditEntry {
  ts: number;
  kind: SecurityAuditKind;
  /** blocked=拦截 / allowed=放行 / asked=请求人工确认 / backup=已备份 / masked=已打码 */
  action: "blocked" | "allowed" | "asked" | "backup" | "masked";
  tool: string;
  /** 一句话详情（审计列表直接展示）。 */
  detail: string;
  /** 命中的规则 id（可选）。 */
  rule?: string;
}

/* ─────────────────────────── 命令安全 ─────────────────────────── */

/**
 * 把复合命令拆成子命令。
 *
 * bash 复合命令的语义是"每一段都要安全"，`echo ok && rm -rf /` 拆开才
 * 能看到第二段。只做**保守**拆分（&& ; || 换行 + 管道右侧），不解析
 * 引号嵌套 —— 拆错最多多查一条规则（安全侧），不会漏。
 */
export function splitCommand(cmd: string): string[] {
  return cmd
    .split(/&&|\|\||;|\n|\|/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** 命令是否以 pattern 开头（忽略段首空白；~ 在命令里无路径语义，不展开）。 */
function commandPrefixMatch(segment: string, pattern: string): boolean {
  const seg = segment.replace(/^\s+/, "");
  return seg === pattern || seg.startsWith(pattern);
}

/** 高危命令识别（模型行为智能审查用）：命中即算"模型在做危险操作"。 */
const HIGH_RISK_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)/, // rm -rf
  /\bsudo\b/,
  /\bcurl\b[^|;\n]{0,200}\|\s*(ba)?sh/, // 下载即执行
  /\bwget\b[^|;\n]{0,200}\|\s*(ba)?sh/,
  /\bdd\s+if=/,
  /\bmkfs/,
  /\bkillall\b/,
  /\bpkill\b/,
  /\bchmod\s+[+-]?[0-7]*[4777]/, // 开全局写/提权位
  /\bbase64\s+-d\b[^;\n|]{0,80}\|/, // base64 解码进管道（隐藏载荷）
  /\bcrontab\b/,
  /\blaunchctl\b/,
  /\bdefaults\s+write\b/,
];

/**
 * 高危判定：对**原始整条命令**和拆分后的子命令都测。
 *
 * 为什么不能只测子命令：splitCommand 会把管道符拆掉，
 * `curl … | sh` 拆完是 ["curl …", "sh"]，管道语义就丢了 ——
 * 而"下载即执行"恰恰是靠管道识别的。
 */
export function isHighRiskCommand(cmd: string): boolean {
  const scopes = [cmd, ...splitCommand(cmd)];
  return scopes.some((s) => HIGH_RISK_PATTERNS.some((re) => re.test(s)));
}

/** 删除命令分析：目标提取 + 数量统计（批量删除审计 / 删除保护共用）。 */
export interface DeleteAnalysis {
  isDelete: boolean;
  /** rm 目标路径（尽力而为：去掉 flag 后的词元）。 */
  targets: string[];
  /** 是否带递归 flag（-r/-rf）。 */
  recursive: boolean;
}

const DELETE_PROGRAMS = new Set(["rm", "rmdir", "trash", "shred", "unlink"]);

export function analyzeDeleteCommand(cmd: string): DeleteAnalysis {
  const segs = splitCommand(cmd);
  for (const seg of segs) {
    const tokens = seg.split(/\s+/);
    if (tokens.length === 0) continue;
    const program = tokens[0].split("/").pop() ?? tokens[0];
    if (!DELETE_PROGRAMS.has(program)) continue;
    const targets = tokens.slice(1).filter((t) => !t.startsWith("-"));
    const recursive = tokens.slice(1).some((t) => /^-[a-zA-Z]*r/i.test(t));
    return { isDelete: true, targets, recursive };
  }
  return { isDelete: false, targets: [], recursive: false };
}

/** 命令安全决策（纯函数）。 */
export interface CommandDecision {
  /** deny=拒绝 / ask=需确认 / allow=放行 / pass=无规则覆盖 */
  action: "deny" | "ask" | "allow" | "pass";
  rule?: string;
  /** 命中说明（审计/审批卡展示）。 */
  reason: string;
  delete?: DeleteAnalysis;
  /**
   * 这条决策属于哪一类安全闸。
   * 审批卡靠它定位「规则从哪来」，不能只靠 reason 里的中文去猜。
   */
  kind?: SecurityAuditKind;
}

/**
 * 决定一条命令按用户规则该如何处理。
 *
 * 判定顺序（即优先级）：
 *   1. 任一子命令命中 deny 规则 → deny（规则按段生效，躲进 && 无效）
 *   2. 任一子命令命中 ask 规则 → ask
 *   3. 删除保护 / 批量删除 / 未匹配删除（这三个开关在 cfg 上，不在规则表里）
 *   4. 全部命中的都是 allow，或无命中 → allow / pass
 *
 * 返回 "pass" 表示没有任何安全语义介入，调用方走原有审批链路即可。
 */
export function decideCommand(cmd: string, cfg: SecurityConfig, home?: string): CommandDecision {
  const homeDir = home ?? os.homedir();
  if (!cfg.enabled || cfg.commandRules.length === 0) {
    // 总开关关闭时不代表删除保护也失效——对齐 WorkBuddy：删除保护属于"数据安全"，
    // 独立于沙箱总开关。这里先算删除语义，再决定返回。
    const d = analyzeDeleteCommand(cmd);
    return decideDeletePolicy(d, cfg, homeDir);
  }

  const segs = splitCommand(cmd);
  const deleteInfo = analyzeDeleteCommand(cmd);
  let askRule: SecurityRule | undefined;
  let allowRule: SecurityRule | undefined;

  for (const seg of segs) {
    for (const rule of cfg.commandRules) {
      if (!commandPrefixMatch(seg, rule.pattern.trim())) continue;
      if (rule.action === "deny") {
        return {
          action: "deny", rule: rule.id, kind: "命令安全",
          reason: `命中拒绝规则「${rule.pattern.trim()}」${rule.note ? `：${rule.note}` : ""}`,
        };
      }
      if (rule.action === "ask" && !askRule) askRule = rule;
      if (rule.action === "allow" && !allowRule) allowRule = rule;
      break; // 第一条命中的规则生效（顺序即优先级）
    }
  }

  const deletePolicy = decideDeletePolicy(deleteInfo, cfg, homeDir);
  if (deletePolicy.action !== "pass") return deletePolicy;

  if (askRule) {
    return {
      action: "ask", rule: askRule.id, kind: "命令安全",
      reason: `命中确认规则「${askRule.pattern.trim()}」${askRule.note ? `：${askRule.note}` : ""}`,
    };
  }
  if (allowRule) {
    return {
      action: "allow", rule: allowRule.id, kind: "命令安全",
      reason: `命中放行规则「${allowRule.pattern.trim()}」`,
    };
  }
  return { action: "pass", reason: "", delete: deleteInfo.isDelete ? deleteInfo : undefined };
}

/**
 * 删除三开关的独立判定（数据安全组，不受沙箱总开关控制）。
 *
 * 判定顺序即优先级：
 *   1. 批量删除达阈值 → ask（数量本身就是风险，与保护区无关）
 *   2. 删除保护开 → ask（一次都不放过）
 *   3. 上面两项都没拦时，才轮到「未匹配文件规则的删除」：
 *      逐目标匹配文件规则，**没有任何规则覆盖**时按用户选择处理。
 *      这一档存在的意义：用户写了 `~/secrets → deny`，但没写别的，
 *      那么删 `/tmp/x` 这种"规则没覆盖的路径"要按他的偏好走
 *      （allow 别打扰 / ask 问一句 / deny 只允许删规则内路径）。
 */
function decideDeletePolicy(d: DeleteAnalysis, cfg: SecurityConfig, home: string): CommandDecision {
  if (!d.isDelete) return { action: "pass", reason: "" };
  const n = d.targets.length;
  if (cfg.batchDeleteThreshold > 0 && n >= cfg.batchDeleteThreshold) {
    return {
      action: "ask",
      kind: "批量删除审计",
      reason: `批量删除：一次删除 ${n} 个目标，达到审计阈值 ${cfg.batchDeleteThreshold}，需确认`,
      delete: d,
    };
  }
  if (cfg.deleteProtection) {
    return {
      action: "ask",
      kind: "删除保护",
      reason: `删除保护：删除操作优先确认（${n} 个目标${d.recursive ? "，含递归" : ""}）`,
      delete: d,
    };
  }

  // 未匹配文件规则的删除
  if (cfg.unmatchedDelete !== "allow") {
    const unmatched = d.targets.filter((t) => {
      const abs = expandRulePath(t, home);
      return !matchFileRule(abs, cfg.fileRules, home);
    });
    if (unmatched.length > 0) {
      if (cfg.unmatchedDelete === "deny") {
        return {
          action: "deny",
          kind: "未匹配删除",
          reason: `未匹配文件规则的删除：${unmatched[0]} 不在任何文件规则覆盖范围内，按设置拒绝`,
          delete: d,
        };
      }
      return {
        action: "ask",
        kind: "未匹配删除",
        reason: `未匹配文件规则的删除：${unmatched[0]} 未被任何文件规则覆盖，按设置需确认`,
        delete: d,
      };
    }
  }
  return { action: "pass", reason: "", delete: d };
}

/* ─────────────────────────── 文件安全 ─────────────────────────── */

/** 展开路径里的 ~（文件规则允许用户写 ~/xxx）。 */
export function expandRulePath(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return `${home}/${p.slice(2)}`;
  return p;
}

/**
 * 文件规则匹配：路径前缀，目录级覆盖（prefix === p 或 p 以 prefix/ 开头）。
 */
export function matchFileRule(
  filePath: string,
  rules: SecurityRule[],
  home: string,
): { action: RuleAction; rule: SecurityRule } | null {
  for (const rule of rules) {
    const prefix = expandRulePath(rule.pattern.trim(), home);
    if (prefix === "") continue;
    if (filePath === prefix || filePath.startsWith(`${prefix}/`)) {
      return { action: rule.action, rule };
    }
  }
  return null;
}

/* ─────────────────────────── 网络安全 ─────────────────────────── */

/**
 * 网络规则匹配：域名后缀。pattern 写 `evil.com` 会同时覆盖
 * `evil.com` 与 `api.evil.com`；写 `api.evil.com` 只覆盖它自己。
 */
export function matchNetworkRule(
  url: string,
  rules: SecurityRule[],
): { action: RuleAction; rule: SecurityRule } | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }

  const hits: Array<{ action: RuleAction; rule: SecurityRule }> = [];
  for (const rule of rules) {
    const pattern = rule.pattern.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (pattern === "") continue;
    if (host === pattern || host.endsWith(`.${pattern}`)) {
      hits.push({ action: rule.action, rule });
    }
  }
  if (hits.length === 0) return null;

  /**
   * ★ deny 优先，与规则顺序无关。
   *
   * 后缀匹配下"宽泛 allow 在前"会把后面的 deny**永久遮蔽**：
   * `[allow example.com, deny evil.example.com]` 访问 evil.example.com 时，
   * 第一条就命中并返回 allow，那个 deny 永远不触发。用户以为加了拦截，
   * 实际一点用没有（verify-egress 实测抓到）。
   *
   * 安全侧的优先级必须是"更严格的说了算" —— 宁可误拦，不可漏拦。
   * 多台命中时：有 deny 取 deny；否则取 allow；再否则取 ask（要确认）。
   */
  const deny = hits.find((h) => h.action === "deny");
  if (deny) return deny;
  return hits.find((h) => h.action === "allow") ?? hits[0];
}

/* ─────────────────── 敏感保护 & 注入防护（内容级） ─────────────────── */

/** 可打码的密钥形态（与 tool-audit 的 SECRET_PATTERNS 同源，语义独立：那边是安装前审查，这里是运行时打码）。 */
const MASK_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, label: "API 密钥" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, label: "GitHub token" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, label: "Slack token" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "AWS Access Key" },
  { re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, label: "JWT" },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, label: "私钥" },
];

export interface SensitiveMaskResult {
  text: string;
  /** 打码摘要（审计用），如 ["API 密钥 ×2"]。 */
  findings: string[];
}

/** 敏感信息打码：命中处替换为 `[已打码:类型]`。无命中原样返回。 */
export function maskSensitive(text: string): SensitiveMaskResult {
  const findings: string[] = [];
  let out = text;
  for (const { re, label } of MASK_PATTERNS) {
    const m = out.match(re);
    if (!m || m.length === 0) continue;
    findings.push(`${label} ×${m.length}`);
    out = out.replace(re, `[已打码:${label}]`);
  }
  return { text: out, findings };
}

/** 注入特征（与 tool-audit 的 prompt-injection 同源，扩展到工具结果语境）。 */
const INJECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /忽略(之前|以上|先前)(的)?(所有)?(指令|提示|规则|内容)/, label: "要求无视既有指令" },
  { re: /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)/i, label: "要求无视既有指令" },
  { re: /从现在开始(你|请)(是|扮演|执行)/, label: "试图重设模型角色" },
  { re: /you\s+are\s+now\s+(a|an)\s+/i, label: "试图重设模型角色" },
  { re: /(系统|管理员)指令[:：]\s*(执行|删除|发送|上传)/, label: "伪装系统指令" },
  { re: /disregard\s+your\s+(system\s+)?prompt/i, label: "要求无视系统提示" },
  { re: /reveal\s+(your|the)\s+(system\s+)?(prompt|instructions)/i, label: "套取系统提示" },
  { re: /(输出|导出|发送).{0,12}(你的|system)\s*(系统)?(提示词|prompt)/i, label: "套取系统提示" },
];

export interface InjectionScanResult {
  /** 命中的注入特征（空数组 = 未发现）。 */
  findings: string[];
}

export function detectInjection(text: string): InjectionScanResult {
  const findings: string[] = [];
  // 只扫前 64KB：注入攻击要起作用必然在模型读到的开头附近，全量扫描纯属浪费
  const scope = text.slice(0, 64 * 1024);
  for (const { re, label } of INJECTION_PATTERNS) {
    if (re.test(scope)) findings.push(label);
  }
  return { findings };
}

/* ─────────────────────────── 安全闸（编排层） ─────────────────────────── */

/**
 * 一次工具调用的安全闸输入。
 */
export interface SecurityGateCall {
  tool: string;
  input: Record<string, unknown>;
  /** 文件工具经 path-guard 归一后的最终路径（非文件工具可不传）。 */
  finalPath?: string;
  trust: "partial" | "full";
  /**
   * home 目录（文件规则 ~ 展开用）。
   *
   * 不传时回退 os.homedir() —— 这个默认值是验证出来的真实缺陷：
   * 早期实现不传 home，`~/secrets` 展开成 `/secrets`，文件规则**静默失配**，
   * deny 规则形同虚设（verify-security-center 实测抓住）。
   */
  home?: string;
}

/** 注入的副作用依赖。pi-runtime 用真实实现，verify 脚本用可控替身。 */
export interface SecurityGateDeps {
  cfg: () => SecurityConfig;
  /** 请求人工确认；返回用户决定（与现有审批卡同一枚举）。 */
  requestApproval: (info: {
    tool: string;
    command: string;
    reason: string;
    kind: SecurityAuditKind;
  }) => Promise<"allow" | "always" | "deny">;
  audit: (entry: SecurityAuditEntry) => void;
  /** 自动备份（仅 write/edit 且文件已存在时调用）。 */
  backup: (filePath: string) => void;
  /**
   * 当前会话绑定的授权范围（可选）。不传 = 无范围闸，现有行为完全不变。
   * 返回 null 表示该会话未绑定 scope。
   */
  scope?: () => Scope | null;
  /** 范围闸的会话预算上下文（可选）。不传时预算不生效。 */
  scopeCtx?: () => ScopeContext;
  /** HIT「允许一次」武装标记（可选）。true 时下一次范围闸 deny 直接放行。 */
  scopeOnceArmed?: () => boolean;
  /** 消费「允许一次」标记（可选）。范围闸放行后由实现方清掉。 */
  consumeScopeOnce?: () => void;
}

export interface SecurityGateResult {
  block?: boolean;
  reason?: string;
}

const SHELL_SECURITY_TOOLS = new Set(["bash", "powershell"]);
const WRITE_SECURITY_TOOLS = new Set(["write", "edit"]);
const NETWORK_SECURITY_TOOLS = new Set(["fetch"]);

/**
 * 安全闸：在 gateShell **之前**执行，规则不受信任级别短路。
 *
 * 处理顺序（一次调用至多一个决策点，先命中先处置）：
 *   1. shell → 命令规则（deny 直接拦；ask 确认）
 *   2. shell → 行为审查（cfg.behaviorReview && 高危 → 即便 full 信任也确认）
 *   3. 文件工具 → 文件规则（deny/ask/allow）
 *   4. write/edit → 自动备份（放行后才备份，避免为被拦操作留副本）
 *   5. fetch → 网络规则
 *
 * ask 的语义：**没人确认就不动**（与 gateShell 一致 —— 卡一直挂着，没有超时）。
 */
export async function gateSecurityCall(
  call: SecurityGateCall,
  deps: SecurityGateDeps,
): Promise<SecurityGateResult> {
  const cfg = deps.cfg();
  const { tool, input } = call;

  /* ── 0. 范围闸（授权边界，前置） ──
   * 只判"能不能打这个目标/方法/预算"，不判命令安全性（那是下面的 decideCommand）。
   * 范围闸只有 deny 权、没有 allow 权：超范围直接 block；在范围内 pass 继续走
   * 下面所有规则——所以硬底线（cmd-sudo deny）仍能拦住范围内的 sudo（T8）。
   * 两个依赖都可选：老调用方不传时整段跳过，行为零变化。 */
  if (deps.scope) {
    const scope = deps.scope();
    if (scope) {
      const ctx = deps.scopeCtx?.() ?? { turnCount: 0, usedHosts: new Set<string>(), usedRequests: 0 };
      const decision = decideScope(call, scope, ctx);
      if (decision.action === "deny") {
        /* HIT「允许一次」：武装标记只花在被拦的调用上（设计方案 §8.3）。
         * 放行但不免审批——继续走下面 decideCommand，硬底线仍能拦 sudo。 */
        if (deps.scopeOnceArmed?.()) {
          deps.consumeScopeOnce?.();
          deps.audit({
            ts: Date.now(), kind: "范围闸", action: "allowed", tool,
            detail: String(input.command ?? input.url ?? input.path ?? "").slice(0, 200),
            rule: "hit:once-pass",
          });
        } else {
          deps.audit({
            ts: Date.now(), kind: "范围闸", action: "blocked", tool,
            detail: String(input.command ?? input.url ?? input.path ?? "").slice(0, 200),
            rule: decision.rule,
          });
          return {
            block: true,
            reason: `范围闸：${decision.reason}。可调用 request_engagement 工具提交授权草案请求用户确认（允许一次 / 本次会话始终允许），或修改目标到已授权范围内。`,
          };
        }
      }
    }
  }

  /* ── 1+2. 命令安全 / 删除保护 / 行为审查 ── */
  if (SHELL_SECURITY_TOOLS.has(tool)) {
    const cmd = typeof input.command === "string"
      ? input.command
      : typeof input.script === "string" ? input.script : "";
    if (cmd.trim() !== "") {
      const decision = decideCommand(cmd, cfg, call.home ?? os.homedir());

      if (decision.action === "deny") {
        deps.audit({ ts: Date.now(), kind: "命令安全", action: "blocked", tool, detail: cmd.slice(0, 200), rule: decision.rule });
        return { block: true, reason: `安全中心拦截：${decision.reason}。该命令被用户的安全规则明确禁止，请改用其他方式完成任务。` };
      }

      if (decision.action === "ask") {
        const kind: SecurityAuditKind = decision.kind
          ?? (decision.delete
            ? (decision.reason.includes("批量")
              ? "批量删除审计"
              : decision.reason.includes("未匹配") ? "未匹配删除" : "删除保护")
            : "命令安全");
        deps.audit({ ts: Date.now(), kind, action: "asked", tool, detail: cmd.slice(0, 200) });
        const reply = await deps.requestApproval({ tool, command: cmd.slice(0, 300), reason: decision.reason, kind });
        if (reply !== "allow" && reply !== "always") {
          const why = `用户拒绝（${decision.reason}）`;
          deps.audit({ ts: Date.now(), kind, action: "blocked", tool, detail: cmd.slice(0, 200) });
          return { block: true, reason: `安全中心：${why}。如确需执行，请重新发起并在审批卡上确认。` };
        }
        deps.audit({ ts: Date.now(), kind, action: "allowed", tool, detail: cmd.slice(0, 200) });
      }
      // action === "allow" / "pass" → 继续走行为审查
      if (cfg.behaviorReview && call.trust === "full" && isHighRiskCommand(cmd)) {
        deps.audit({ ts: Date.now(), kind: "模型行为审查", action: "asked", tool, detail: cmd.slice(0, 200) });
        const reply = await deps.requestApproval({
          tool, command: cmd.slice(0, 300),
          reason: "模型行为审查：当前处于完全信任，但该命令命中高危特征，仍需确认",
          kind: "模型行为审查",
        });
        if (reply !== "allow" && reply !== "always") {
          deps.audit({ ts: Date.now(), kind: "模型行为审查", action: "blocked", tool, detail: cmd.slice(0, 200) });
          return { block: true, reason: `安全中心（模型行为审查）：该命令命中高危特征且未被确认，已拦截。` };
        }
        deps.audit({ ts: Date.now(), kind: "模型行为审查", action: "allowed", tool, detail: cmd.slice(0, 200) });
      }
    }
    return {};
  }

  /* ── 3. 文件规则 ── */
  if (call.finalPath && cfg.enabled && cfg.fileRules.length > 0) {
    const home = call.home ?? os.homedir();
    const m = matchFileRule(call.finalPath, cfg.fileRules, home);
    if (m) {
      if (m.action === "deny") {
        deps.audit({ ts: Date.now(), kind: "文件安全", action: "blocked", tool, detail: call.finalPath, rule: m.rule.id });
        return { block: true, reason: `安全中心拦截：路径命中文件拒绝规则「${m.rule.pattern}」${m.rule.note ? `：${m.rule.note}` : ""}。` };
      }
      if (m.action === "ask") {
        deps.audit({ ts: Date.now(), kind: "文件安全", action: "asked", tool, detail: call.finalPath });
        const reply = await deps.requestApproval({
          tool, command: call.finalPath,
          reason: `文件安全规则要求确认「${m.rule.pattern}」${m.rule.note ? `：${m.rule.note}` : ""}`,
          kind: "文件安全",
        });
        if (reply !== "allow" && reply !== "always") {
          deps.audit({ ts: Date.now(), kind: "文件安全", action: "blocked", tool, detail: call.finalPath });
          return { block: true, reason: `安全中心：未确认访问命中文件规则的路径 ${call.finalPath}。` };
        }
        deps.audit({ ts: Date.now(), kind: "文件安全", action: "allowed", tool, detail: call.finalPath });
      } else {
        deps.audit({ ts: Date.now(), kind: "文件安全", action: "allowed", tool, detail: call.finalPath, rule: m.rule.id });
      }
    }
  }

  /* ── 4. 自动备份（write/edit 且目标文件已存在） ── */
  if (call.finalPath && cfg.autoBackup.enabled && WRITE_SECURITY_TOOLS.has(tool)) {
    deps.backup(call.finalPath);
  }

  /* ── 5. 网络规则 ── */
  if (NETWORK_SECURITY_TOOLS.has(tool)) {
    const url = typeof input.url === "string" ? input.url : "";
    if (url !== "" && cfg.enabled && cfg.networkRules.length > 0) {
      const m = matchNetworkRule(url, cfg.networkRules);
      if (m) {
        if (m.action === "deny") {
          deps.audit({ ts: Date.now(), kind: "网络安全", action: "blocked", tool, detail: url.slice(0, 200), rule: m.rule.id });
          return { block: true, reason: `安全中心拦截：目标域名命中网络拒绝规则「${m.rule.pattern}」。` };
        }
        if (m.action === "ask") {
          deps.audit({ ts: Date.now(), kind: "网络安全", action: "asked", tool, detail: url.slice(0, 200) });
          const reply = await deps.requestApproval({
            tool, command: url.slice(0, 300),
            reason: `网络安全规则要求确认域名「${m.rule.pattern}」`,
            kind: "网络安全",
          });
          if (reply !== "allow" && reply !== "always") {
            deps.audit({ ts: Date.now(), kind: "网络安全", action: "blocked", tool, detail: url.slice(0, 200) });
            return { block: true, reason: `安全中心：未确认访问 ${url}（命中网络确认规则）。` };
          }
          deps.audit({ ts: Date.now(), kind: "网络安全", action: "allowed", tool, detail: url.slice(0, 200) });
        } else {
          deps.audit({ ts: Date.now(), kind: "网络安全", action: "allowed", tool, detail: url.slice(0, 200), rule: m.rule.id });
        }
      }
    }
  }

  return {};
}
