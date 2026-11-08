/**
 * 被拒（denial）检测 —— 把"命令跑挂了"和"沙箱把它挡了"分开，并给出提权建议。
 *
 * ## 这个文件补的是什么洞
 *
 * 沙箱生效之后，最常见的失败不是崩溃，而是**静默被拒**：
 *
 *   · seatbelt 下 `cat ~/.ssh/id_rsa` → `Operation not permitted`，退出码 1
 *   · 断网下 `npm install` → 只在最后一行报 `EAI_AGAIN` / `getaddrinfo`
 *   · docker 下 `touch /etc/x` → `Read-only file system`
 *
 * 对模型来说这些都是"普通报错"，于是它会做最坏的三件事：换写法再试一遍
 * （已被内核拒绝，重试必然再失败）、怀疑自己的命令写错、或者直接放弃并
 * 编一个"环境不支持"的理由。**模型不知道真正的阻塞点在哪，就只能瞎试。**
 *
 * Codex 在这一点上做得很干净：`is_likely_sandbox_denied` 一旦判定"像被拒"，
 * 就把结论＋下一步动作交给模型（"rerun with `require_escalated` +
 * justification"），而不是把裸 stderr 丢回去。这里补的是同一件事。
 *
 * ## 为什么必须是纯函数
 *
 * 判定逻辑要能被门禁逐条锁死（假阳性会让模型无端申请提权，假阴性会让它
 * 死循环重试）。所以：零 IO、零依赖、输入只有"结果 + 策略"，输出只有结论。
 * 真正的动作（弹审批卡）留给调用方 —— 与 `approval-rules`/`mandate` 同样的分工。
 *
 * ## 为什么"计划"写在字符串里而不是加事件字段
 *
 * 模型看到的是工具返回的文本。把建议直接写成模型可读的段落，是唯一
 * 保证它一定被读到的位置；另开一个事件字段还得祈祷 provider 会渲染。
 * 结构化部分（`decision`）同时返回，供门禁与审计使用。
 */

/** 阻塞资源的分类。模型据此知道自己缺的是"文件"还是"网"。 */
export type DenialKind = "file-system" | "network";

/** 为什么判定为被拒 —— 每一条都对应一个可验证的签名。 */
export type DenialEvidence =
  /** errno 层：`Operation not permitted` / `Permission denied` / `Read-only file system` */
  | "errno"
  /** 网络名解析/连不上：`getaddrinfo` / `EAI_AGAIN` / `ENOTFOUND` / `temporary failure in name resolution` */
  | "dns"
  /** 连接被拒/超时（断网时直连也可能落在这里） */
  | "connect"
  /** macOS seatbelt 的 syscall 层拒绝：`Sandbox: <命令>(pid) deny(1) file-read-data <路径>` */
  | "seatbelt-log"
  /** 我们自己的沙箱助手/代理给的拒绝文案 */
  | "own-marker";

/**
 * 判定结论。
 *
 * `kind` 为 null 表示"看起来像被拒，但判断不出是哪类资源" —— 这种情况
 * **不**给提权建议（宁可不建议，也不能误导模型去要一个用不上的权限）。
 */
export interface DenialDecision {
  denied: boolean;
  kind: DenialKind | null;
  evidence: DenialEvidence | null;
  /** 命中的原文片段（截断到 160 字，用于审计与卡片说明）。 */
  marker?: string;
  /** 从 seatbelt 日志里抠出来的目标路径（有就带上，能直接当提权范围）。 */
  path?: string;
  /** 模型可读的替代输出；null 表示不改写原文。 */
  rewrite: string | null;
  /** 给调用方的动作建议。 */
  action: "none" | "request-more-permissions" | "escalate-unsandboxed";
}

/** 判定所需的最小策略面（从 SandboxConfig 收窄，避免本模块依赖 sandbox-policy）。 */
export interface DenialPolicyView {
  mode: "off" | "docker" | "seatbelt" | "bwrap";
  /** 沙箱是否允许出网。 */
  allowNetwork: boolean;
  /** 会话是否处于"少问/自主"档（决定建议哪一档提权）。 */
  autonomous: boolean;
}

/**
 * errno 签名表。
 *
 * 为什么要分这么多条而不是一个 `permission denied`：
 * 中文/英文 locale、不同 shell、不同工具链的报错文案差异极大，
 * 而且 `Read-only file system` 与 `Permission denied` 对应的是**不同**
 * 的策略面（前者是挂载只读，后者是 access 拒绝），提权范围不一样。
 */
const FS_SIGNATURES: Array<{ re: RegExp; label: string }> = [
  { re: /operation not permitted/i, label: "Operation not permitted" },
  { re: /permission denied/i, label: "Permission denied" },
  { re: /read-only file system/i, label: "Read-only file system" },
  { re: /sandbox_init|sandbox_apply/i, label: "sandbox_apply" },
  { re: /not permitted by the sandbox|denied by sandbox policy/i, label: "denied by sandbox policy" },
  /** Cortex 自己写的拒绝文案（egress 代理与 seatbelt 执行层） */
  { re: /命中拒绝规则|已被沙箱拒绝|沙箱拒绝/i, label: "cortex-sandbox" },
];

const NET_SIGNATURES: Array<{ re: RegExp; label: string }> = [
  { re: /temporary failure in name resolution/i, label: "Temporary failure in name resolution" },
  { re: /could not resolve host/i, label: "Could not resolve host" },
  { re: /\bEAI_AGAIN\b/, label: "EAI_AGAIN" },
  { re: /\bENOTFOUND\b/, label: "ENOTFOUND" },
  { re: /getaddrinfo/i, label: "getaddrinfo" },
  { re: /\bECONNREFUSED\b/, label: "ECONNREFUSED" },
  { re: /\bETIMEDOUT\b/, label: "ETIMEDOUT" },
  { re: /network is unreachable|no route to host/i, label: "network unreachable" },
  { re: /\bENETUNREACH\b/, label: "ENETUNREACH" },
  { re: /\bEPROXYBLOCKED\b|blocked-by-(policy|allowlist|denylist|mitm)/i, label: "egress blocked" },
];

/**
 * seatbelt 内核日志形态。两种都见过：
 *
 *   `Sandbox: bash(1234) deny(1) file-write-create /Users/x/y`
 *   `Sandbox: node(5678) deny file-read-data /Users/x/.ssh/id_rsa`
 *
 * 抓它有两个作用：一是**最可信**的凭证（这是内核自己说的，不是应用层猜的），
 * 二是能把违规**路径**一起捞出来，提权范围就不必让用户手填。
 */
const SEATBELT_LOG_RE = /Sandbox:\s*(\S+?)\(\d+\)\s+deny\(\d*\)\s+([a-z-]+)\s+(\S+)/;

/**
 * 判断一段输出是否"像被沙箱拒了"，并给出改写后的模型可读文本。
 *
 * @param output  工具输出的原文（stdout+stderr 合并后的）
 * @param exitCode 退出码；非 0 才可能是"被拒"，0 一律不判
 * @param policy  当前沙箱姿态
 */
export function classifyDenial(
  output: string,
  exitCode: number | null,
  policy: DenialPolicyView,
): DenialDecision {
  const none: DenialDecision = {
    denied: false, kind: null, evidence: null, rewrite: null, action: "none",
  };

  // 没开沙箱就谈不上"被沙箱拒" —— 那些 errno 是真·系统权限，得让模型看原文
  if (policy.mode === "off") return none;
  // 成功退出不判：被拒的命令几乎不会以 0 退出（例外见下）
  if (exitCode === null || exitCode === 0) return none;

  const text = output ?? "";

  // ① 内核日志最权威，先看它
  const m = SEATBELT_LOG_RE.exec(text);
  if (m) {
    const op = m[2];
    const kind: DenialKind = /net|socket|connect/.test(op)
      ? "network"
      : "file-system";
    return buildDecision(kind, "seatbelt-log", m[0], m[3], policy, exitCode);
  }

  // ② 网络签名
  for (const sig of NET_SIGNATURES) {
    if (sig.re.test(text)) {
      return buildDecision("network", "dns", sig.label, undefined, policy, exitCode);
    }
  }

  // ③ 文件/进程签名
  for (const sig of FS_SIGNATURES) {
    if (sig.re.test(text)) {
      return buildDecision("file-system", "errno", sig.label, undefined, policy, exitCode);
    }
  }

  return none;
}

function buildDecision(
  kind: DenialKind,
  evidence: DenialEvidence,
  marker: string,
  path: string | undefined,
  policy: DenialPolicyView,
  exitCode: number | null,
): DenialDecision {
  const action = suggestAction(kind, policy);
  return {
    denied: true,
    kind,
    evidence,
    marker: marker.slice(0, 160),
    path,
    action,
    rewrite: renderForModel(kind, policy, action, { marker, path, exitCode, evidence }),
  };
}

/**
 * 给出动作建议。
 *
 * ## 为什么不总是建议"提权"
 *
 * 断网是**用户主动选的安全姿态**（`allowNetwork=false`），把它当成"缺权限"
 * 会让模型去申请开网 —— 等于每次让它自己解开自己的锁。所以：
 *   · 网络被拒且沙箱本就不许出网 → `request-more-permissions`
 *     （这是一个**明确、可审批**的请求，而不是背地里换条路）
 *   · 文件被拒 → 分档：自主档直接建议提权（少问档本来就是
 *     "别烦我，能批就批"），非自主档建议先申请附加只读/可写根
 */
function suggestAction(
  kind: DenialKind,
  policy: DenialPolicyView,
): DenialDecision["action"] {
  if (kind === "network") return "request-more-permissions";
  return policy.autonomous ? "escalate-unsandboxed" : "request-more-permissions";
}

/**
 * 生成模型可读的替代输出。
 *
 * 三条要求（都是踩出来的）：
 *   1. **先说结论**：这是被挡，不是你写错了 —— 否则模型第一反应是改命令。
 *   2. **说清楚是哪个面**：文件还是网；给了路径就把路径带上。
 *   3. **给唯一正确的下一步**，并明确"不要重试同一写法" —— 内核拒绝是
 *      确定性的，重试只会浪费一整轮。
 *
 * 原文仍然保留在下方：有些"被拒"其实是应用自己包装出来的（比如 npm 把
 * DNS 失败包成一行日志），模型偶尔需要原文判断细节。
 */
function renderForModel(
  kind: DenialKind,
  policy: DenialPolicyView,
  action: DenialDecision["action"],
  ctx: { marker: string; path?: string; exitCode: number | null; evidence: DenialEvidence },
): string {
  const head = kind === "network"
    ? "这次失败是**沙箱的网络策略**挡住了出网，不是你命令写错了。"
    : "这次失败是**沙箱的文件权限**挡住了这次访问，不是你命令写错了。";

  const why = kind === "network"
    ? (policy.allowNetwork
      ? `目标域名不在出网白名单里（代理在 TCP 层拒绝，${ctx.marker}）。`
      : `当前沙箱没有出网能力（${ctx.marker}）。`)
    : `目标路径超出了本次会话允许的范围${ctx.path ? `：${ctx.path}` : ""}（${ctx.marker}）。`;

  const next = action === "escalate-unsandboxed"
    ? [
      "**不要**用同样的写法重试 —— 已经被内核拒绝，重试必然再失败。",
      "需要这次操作时，用 `sandbox_permissions` 显式申请提权（会自动弹审批卡），并在 `justification` 里写清为什么要访问它。",
    ]
    : [
      "**不要**用同样的写法重试 —— 已经被内核拒绝，重试必然再失败。",
      kind === "network"
        ? "如果这一步确实需要联网，请让用户在本会话里放行对应域名；或改用不需要出网的方案。"
        : "如果这一步确实需要该路径，请让用户在本会话里授权该目录；或改用会话目录内的等价路径。",
    ];

  return [
    head,
    why,
    "",
    ...next,
    "",
    "--- 以下为原始输出（供判断细节）---",
  ].join("\n");
}

/**
 * 把改写应用到工具输出上。
 *
 * 独立成函数是因为两个执行通道（docker / seatbelt）都要用，
 * 而"怎么拼"不该各写一遍 —— 拼不一样的文案会让模型看到两种口径。
 */
export function applyDenialRewrite(output: string, decision: DenialDecision): string {
  if (!decision.denied || !decision.rewrite) return output;
  return `${decision.rewrite}\n${output}`;
}
