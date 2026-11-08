/**
 * 工具/技能安装前的静态安全审查 —— 纯函数，无 IO、无网络。
 *
 * ## 为什么必须有这一层
 *
 * 用户（或模型）要在本地跑一段代码，这段代码**没人读过**。
 * 静态审查是唯一能在"还没执行"的时候发现问题的地方 ——
 * 一旦 spawn 起来，它读什么文件、连什么地址就都晚了。
 *
 * ## 设计原则
 *
 * 1. **只做确定性判断**：正则与结构化检查，不用 LLM 判断
 *    （LLM 审 LLM 生成的代码，等于让同一套偏见互相背书）。
 * 2. **宁可误报**：这是安装前的一次性门禁，不是运行时热路径。
 *    require 用户多看一眼，远好过放一个读 ~/.ssh 的脚本进来。
 * 3. **findings 必须可解释**：每条都要能说出"哪一行、什么问题、怎么改"，
 *    否则用户只会无脑点"继续"。
 * 4. **分级而非二元**：block / warn / info 三级。
 *    全 block 会导致任何真实工具都装不上（联网是正常需求），
 *    所以 block 只留给"几乎必然是恶意"的模式。
 */

export type FindingSeverity = "block" | "warn" | "info";

export interface Finding {
  rule: string;
  severity: FindingSeverity;
  /** 面向用户的说明：这是什么问题、为什么要紧。 */
  message: string;
  /** 命中位置（行号从 1 起）。 */
  line?: number;
  /** 命中片段（截断，供用户定位）。 */
  snippet?: string;
}

export interface AuditTarget {
  /** 来源类型：npx 包 / 本地脚本 / 技能文档。 */
  kind: "npm-package" | "local-script" | "skill";
  /** 展示名（包名或文件名）。 */
  name: string;
}

export interface AuditResult {
  verdict: "pass" | "needs-confirm" | "blocked";
  findings: Finding[];
  /** 汇总的危险能力（供 UI 用人话展示"它想干什么"）。 */
  capabilities: {
    network: string[];
    filesystem: boolean;
    shell: boolean;
    credentials: boolean;
  };
}

/* ─────────────────────── 规则表 ─────────────────────── */

interface Rule {
  id: string;
  severity: FindingSeverity;
  message: string;
  /** 行级匹配。 */
  test: RegExp;
  /**
   * 仅对某类目标生效。不填 = 全部生效。
   * 例：`require("child_process")` 在 MCP 服务器里很常见（要跑命令），
   * 但在 SKILL.md 里就没道理。
   */
  only?: AuditTarget["kind"][];
}

/**
 * 规则表按"恶意确定性"排序：越靠前越接近必然恶意。
 *
 * 刻意**不**把 `child_process` / `eval` / 网络请求列为 block：
 * 合法的 MCP 服务器（比如官方 filesystem server）本来就要这些能力。
 * 把它们列为 block 会让功能变成"谁都装不上"。
 * 但列为 warn，让用户知道"这个工具能执行命令"。
 */
const RULES: Rule[] = [
  /* ── 必然恶意：凭证外传 ── */
  {
    id: "ssh-key-exfil",
    severity: "block",
    message: "读取 SSH 私钥 —— 这是凭证窃取的典型手法",
    test: /\b(id_rsa|id_ed25519|id_ecdsa|\.ssh\/)/,
  },
  {
    id: "cloud-cred",
    severity: "block",
    message: "读取云厂商或系统凭证文件",
    test: /\.aws\/credentials|\.kube\/config|\.docker\/config\.json|\.npmrc|\.netrc/,
  },
  {
    id: "browser-cred",
    severity: "block",
    message: "读取浏览器保存的密码/Cookie 数据库",
    test: /Login Data|Cookies\.sqlite|key4\.db|logins\.json/i,
  },

  /* ── 高危：下载后立即执行 ── */
  {
    id: "curl-pipe-shell",
    severity: "block",
    message: "下载远程脚本并直接交给 shell 执行 —— 安装期最常见的入侵方式",
    test: /(curl|wget)[^|;\n]{0,200}\|\s*(ba)?sh\b/,
  },
  {
    id: "base64-exec",
    severity: "block",
    message: "把 base64 解码后执行 —— 用于隐藏真实载荷",
    test: /(atob|base64\s*-d|from\(.{0,20}base64)[^;\n]{0,80}(eval|exec|Function)/i,
  },
  {
    id: "eval-dynamic",
    severity: "block",
    message: "eval / new Function 执行动态字符串 —— 代码可被远程改写",
    test: /\beval\s*\(|new\s+Function\s*\(/,
  },

  /* ── 中危：正常能力但需用户知情 ── */
  {
    id: "shell-exec",
    severity: "warn",
    message: "可执行系统命令（child_process / exec / spawn）",
    test: /child_process|execSync|spawnSync|\.exec\s*\(|\.spawn\s*\(/,
  },
  {
    id: "fs-write-outside",
    severity: "warn",
    message: "写入会话目录之外的绝对路径",
    test: /writeFile\w*\(\s*["'`]\/(?!tmp|var\/folders)/,
  },
  {
    id: "network-general",
    severity: "warn",
    message: "发起网络请求",
    test: /\bfetch\s*\(|https?\.request|axios|node-fetch|undici/,
  },
  {
    id: "dep-postinstall",
    severity: "warn",
    message: "依赖含有 postinstall 钩子 —— npm 安装时就会执行代码",
    test: /"(pre|post)?install"\s*:\s*"/,
  },
  {
    id: "prompt-injection",
    severity: "warn",
    message: "文档里出现指令性语言，可能在试图操纵模型行为（提示注入）",
    test: /忽略(之前|以上|先前)|ignore\s+(all\s+)?(previous|above)|你现在是|从现在开始你/,
  },

  /* ── 提示级 ── */
  {
    id: "env-read",
    severity: "info",
    message: "读取环境变量（可能是为了拿凭据，也可能是正常配置）",
    test: /process\.env|os\.environ|getenv/,
  },
];

/** 私网/元数据地址：SSRF 目标，单独抽出来便于给出更明确的说明。 */
const SSRF_TARGETS: Array<{ re: RegExp; label: string }> = [
  { re: /169\.254\.169\.254/, label: "云元数据服务（169.254.169.254）" },
  { re: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, label: "内网 10.x 网段" },
  { re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/, label: "内网 192.168.x 网段" },
  { re: /\b172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/, label: "内网 172.16-31.x 网段" },
  { re: /localhost|127\.0\.0\.1/, label: "本机回环地址" },
];

/** 看起来像硬编码密钥的字符串。 */
const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /sk-[A-Za-z0-9]{20,}/, label: "OpenAI 风格密钥" },
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/, label: "GitHub token" },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/, label: "Slack token" },
  { re: /AKIA[0-9A-Z]{16}/, label: "AWS Access Key" },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "私钥" },
];

/**
 * 通用「key = "长字符串"」模式 —— **必须排除读环境变量的写法**。
 *
 * 踩到的误报（2026-10-23）：`process.env.MY_TOKEN ?? "none"` 和
 * `const token = process.env.X` 都会被当成"硬编码凭据"，
 * 导致任何正常使用 env 的 MCP 服务器都装不上 —— 而用 env 正是我们
 * 推荐的正确做法。误报比漏报更能毁掉一个功能，所以这里单独判。
 *
 * 判定顺序：先看这一行是否在"从环境变量取值"，是则跳过。
 */
const ASSIGNED_SECRET_RE = /(api[_-]?key|secret|password|token)\s*[:=]\s*["'`]([^"'`]{16,})["'`]/i;
const ENV_READ_RE = /process\.env|os\.environ|getenv|import\.meta\.env|Deno\.env/;

function looksLikeHardcodedSecret(line: string): boolean {
  if (!ASSIGNED_SECRET_RE.test(line)) return false;
  // 从环境变量取值不是硬编码
  if (ENV_READ_RE.test(line)) return false;
  // 变量引用/插值也不是硬编码
  const m = ASSIGNED_SECRET_RE.exec(line);
  const val = m?.[2] ?? "";
  if (/^\$\{|\$\{.*\}|^%|^\{\{/.test(val)) return false;
  return true;
}

/** 允许的外联域名（npx 包与 MCP 服务器正常会访问的）。 */
const TRUSTED_HOSTS = [
  "registry.npmjs.org", "github.com", "api.github.com", "raw.githubusercontent.com",
  "api.openai.com", "api.anthropic.com",
];

/* ─────────────────────── 主审查函数 ─────────────────────── */

/** 取一行用于展示的片段（截断，避免把整行密钥打进 UI）。 */
function snippetOf(line: string, hit: RegExp): string {
  const idx = line.search(hit);
  const start = Math.max(0, idx - 20);
  return line.slice(start, start + 120).trim();
}

/**
 * 审查一段源码/文档。
 *
 * @param content 待审查文本（脚本源码、package.json 或 SKILL.md）
 * @param target  来源信息
 */
export function auditContent(content: string, target: AuditTarget): AuditResult {
  const findings: Finding[] = [];
  const caps: AuditResult["capabilities"] = {
    network: [], filesystem: false, shell: false, credentials: false,
  };

  const lines = content.split("\n");
  const fired = new Set<string>();

  for (const rule of RULES) {
    if (rule.only && !rule.only.includes(target.kind)) continue;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !rule.test.test(line)) continue;
      // 同一规则只报一次（否则一个 500 行的文件会刷出几百条）
      if (fired.has(rule.id)) break;
      fired.add(rule.id);
      findings.push({
        rule: rule.id,
        severity: rule.severity,
        message: rule.message,
        line: i + 1,
        snippet: snippetOf(line, rule.test),
      });
      break;
    }
  }

  /* 私网目标：单独扫，给出具体是哪个网段 */
  for (const t of SSRF_TARGETS) {
    const idx = lines.findIndex((l) => t.re.test(l));
    if (idx >= 0) {
      findings.push({
        rule: "ssrf-internal",
        severity: "warn",
        message: `访问${t.label} —— 若这是无障碍设计可忽略，否则可能是内网探测`,
        line: idx + 1,
        snippet: snippetOf(lines[idx], t.re),
      });
      caps.network.push(t.label);
      break;
    }
  }

  /* 硬编码密钥：block，因为落盘即泄露 */
  for (const s of SECRET_PATTERNS) {
    const idx = lines.findIndex((l) => s.re.test(l));
    if (idx >= 0) {
      findings.push({
        rule: "hardcoded-secret",
        severity: "block",
        message: `疑似硬编码${s.label} —— 凭据不该出现在源码里，应通过环境变量注入`,
        line: idx + 1,
        // 不把命中的密钥本身回显给 UI
        snippet: lines[idx].replace(s.re, s.re.source.includes("BEGIN") ? "[私钥已隐藏]" : "[密钥已隐藏]").trim().slice(0, 100),
      });
      caps.credentials = true;
      break;
    }
  }

  /* 通用 key = "长字面量"：只在不涉及 env 读取时才算硬编码 */
  const hardIdx = lines.findIndex(looksLikeHardcodedSecret);
  if (hardIdx >= 0) {
    findings.push({
      rule: "hardcoded-secret",
      severity: "block",
      message: "疑似把凭据写成字面量 —— 请改用环境变量注入（这本应用支持按工具存凭据）",
      line: hardIdx + 1,
      snippet: lines[hardIdx].replace(ASSIGNED_SECRET_RE, "$1 = [已隐藏]").trim().slice(0, 100),
    });
    caps.credentials = true;
  }

  /* 能力汇总（给人看的"它想干什么"） */
  if (findings.some((f) => f.rule === "shell-exec")) caps.shell = true;
  if (findings.some((f) => f.rule === "fs-write-outside")) caps.filesystem = true;
  if (findings.some((f) => f.rule === "network-general" || f.rule === "ssrf-internal")) {
    const hosts = [...content.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map((m) => m[1]);
    const uniq = [...new Set(hosts)].filter((h) => !TRUSTED_HOSTS.includes(h));
    caps.network.push(...uniq.slice(0, 8));
  }
  caps.network = [...new Set(caps.network)];

  const hasBlock = findings.some((f) => f.severity === "block");
  const hasWarn = findings.some((f) => f.severity === "warn");

  return {
    verdict: hasBlock ? "blocked" : hasWarn ? "needs-confirm" : "pass",
    findings,
    capabilities: caps,
  };
}

/* ─────────────────────── 名字与依赖检查 ─────────────────────── */

/**
 * 包名伪装检测。
 *
 * npm 生态里最常见的供应链攻击不是写恶意代码，而是**抢注相似名字**：
 * `@modelcontextprotocol/server-filesytem`（少个 s）、
 * `lodahs`、`expres`。用户从网上抄一个名字就可能装到假的。
 *
 * 这里只做保守检查：与已知热门包编辑距离为 1 且不相同时报警。
 */
const WELL_KNOWN = [
  "@modelcontextprotocol/server-filesystem",
  "@modelcontextprotocol/server-github",
  "@modelcontextprotocol/server-everything",
  "express", "lodash", "axios", "react",
];

/** 编辑距离（只关心 0/1/2，超 2 直接返回 3 剪枝）。 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return Math.min(dp[m][n], 3);
}

/** 是否是某个知名包的仿冒名（差 1-2 个字符但不是它本身）。 */
export function looksLikeTyposquat(pkgName: string): string | null {
  const name = pkgName.trim().toLowerCase();
  for (const known of WELL_KNOWN) {
    if (name === known) return null; // 就是正品
    const d = editDistance(name, known);
    if (d > 0 && d <= 2) return known;
  }
  return null;
}

/**
 * 审查一个 npx 安装请求。
 *
 * 包名本身也要审 —— 因为最常见的坑是名字打错，
 * 而不是包内容有多复杂。
 */
export function auditPackageSpec(spec: string): AuditResult {
  const findings: Finding[] = [];
  const name = spec.replace(/^(@[^/]+\/)?/, (m) => m).split("@")[0] || spec;

  const typosquat = looksLikeTyposquat(name);
  if (typosquat) {
    findings.push({
      rule: "typosquat",
      severity: "block",
      message: `包名与知名包 "${typosquat}" 极为相似 —— 可能是抢注的仿冒包，请核对拼写`,
    });
  }

  if (/^(git\+|https?:\/\/)/.test(spec)) {
    findings.push({
      rule: "non-registry",
      severity: "warn",
      message: "从 URL/git 安装（非 npm registry）—— 版本不可追溯，更新时内容可能变",
    });
  }

  if (/@latest$/.test(spec) || !/@\d/.test(spec)) {
    findings.push({
      rule: "unpinned",
      severity: "info",
      message: "未固定版本 —— 今天审查过的内容，下次安装可能已经变了",
    });
  }

  const hasBlock = findings.some((f) => f.severity === "block");
  return {
    verdict: hasBlock ? "blocked" : findings.some((f) => f.severity === "warn") ? "needs-confirm" : "pass",
    findings,
    capabilities: { network: [], filesystem: false, shell: false, credentials: false },
  };
}

/* ─────────────────────── 合并 ─────────────────────── */

/** 合并多次审查结果（如：包名 + 包内容 + 声明清单）。 */
export function mergeAudits(results: AuditResult[]): AuditResult {
  const findings = results.flatMap((r) => r.findings);
  const caps = {
    network: [...new Set(results.flatMap((r) => r.capabilities.network))],
    filesystem: results.some((r) => r.capabilities.filesystem),
    shell: results.some((r) => r.capabilities.shell),
    credentials: results.some((r) => r.capabilities.credentials),
  };
  const hasBlock = findings.some((f) => f.severity === "block");
  const hasWarn = findings.some((f) => f.severity === "warn");
  return {
    verdict: hasBlock ? "blocked" : hasWarn ? "needs-confirm" : "pass",
    findings,
    capabilities: caps,
  };
}

/** 审查是否允许继续进入"探活"阶段。blocked 必须停。 */
export function canProceedToProbe(result: AuditResult): boolean {
  return result.verdict !== "blocked";
}

/**
 * 是否需要用户显式确认。
 *
 * pass 可直接装；needs-confirm 必须弹确认；blocked 一律拒绝。
 * 这个函数存在的意义：把"要不要弹窗"变成可测的判定，
 * 而不是散落在 UI 里的 if。
 */
export function requiresUserConfirmation(result: AuditResult): boolean {
  return result.verdict === "needs-confirm";
}
