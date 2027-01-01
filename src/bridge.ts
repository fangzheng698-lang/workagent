/**
 * Renderer 侧对 preload 暴露接口的类型声明。
 *
 * ⚠️ 这里的 RuntimeEvent / RuntimeSnapshot 等类型与 `electron/pi-runtime.ts`
 * 是**镜像关系**（Renderer 不能 import 主进程文件，否则会把 SDK 拖进浏览器包）。
 * 改主进程事件结构时，必须同步改这里 —— 两边不一致的唯一症状是
 * "页面某块永远没数据"，不会有类型报错，所以要在注释里写死这条约束。
 */

export type TrustLevel = "partial" | "full";

/** 与 electron/core/doc-preview.ts 的 DocPreviewProgress 镜像，主进程额外附 requestId。 */
export interface DocPreviewProgress {
  file: string;
  stage: "cache" | "first" | "convert" | "retry" | "rasterize" | "failed";
  label: string;
  elapsedMs: number;
  timeoutMs?: number;
  attempt?: number;
  /** 首页 PNG 缓存路径；面板先画它，完整分页图到了再替换。 */
  preview?: string;
  requestId?: string;
}

export type RuntimeEvent =
  | { type: "ready"; workspace: string; cwd: string; model?: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /** 脱敏代理命中（ADR-0013 P0）：本次请求在本地替换了 N 处敏感面。 */
  | { type: "redacted"; conversationId: string; count: number }
  /** 完成自评结论（同一模型复核本轮答复；fail-open 可能永远不出现）。 */
  | { type: "self-review"; result: { confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[] } }
  /**
   * 设置已变更（主进程写盘后推给渲染层刷新本地镜像）。
   * 目前用于 pi:preset:apply 写"会话绑定专家"后——绑定发生在主进程，
   * 渲染层的 settings 镜像不重拉就会慢一拍（徽标不出）。
   */
  | { type: "settings-changed"; conversationId: string; conversationAgents: Record<string, string>; activeAgentId: string }
  | { type: "workspace-changes"; snapshot: { files: Array<{ path: string; status: string; added: number; removed: number }>; totalAdded: number; totalRemoved: number; hasUntracked: boolean } }
  /** 完成门禁结论（证据是否充分；诊断式，不阻断）。 */
  | { type: "completion-gate"; gate: { decision: "pass" | "fail" | "skip" | "unverified"; failures: string[]; reason: string } }
  /** 自动记忆萃取结论（本轮沉淀进 MEMORY.md / USER.md 多少条；仅真写入时发出）。 */
  | { type: "memory-updated"; applied: number; skipped: number }
  /** 同错两次自动复盘结论（沉淀了几条；applied=0 表示复盘跑了但无可沉淀）。 */
  | { type: "failure-review"; tool: string; reason: string; applied: number }
  /** 技能草案。只通知，不表示已安装。 */
  | { type: "skill-draft"; action: "update" | "create"; name: string; reason: "repeat-success" | "user-correction"; preview: string }
  /**
   * 技能已挂到当前专家。与主进程 RuntimeEvent 的 expert-grew 一一对应。
   * 漏这一支，渲染层收不到热加载，类型检查也会拦住提交。
   */
  | { type: "expert-grew"; expertId: string; expertName: string; skillName: string; file: string; ownedSkills: string[] }
  /** 会话内任务清单（模型通过 task_list 工具维护，UI 只渲染）。 */
  | { type: "task-list"; items: Array<{ id: string; text: string; status: "pending" | "doing" | "done" | "paused" }>; revision: number }
  /** 绕过审计（仅在有需要提醒的项时发出）。 */
  | { type: "bypass-audit"; findings: Array<{ ruleId: string; evidence: string; severity: "critical" | "warning" | "info"; remediation: string }> }
  | { type: "tool-start"; callId: string; tool: string; arg: string }
  | {
      type: "tool-end";
      callId: string;
      tool: string;
      ok: boolean;
      /** 被操作文件的路径（edit/write/read 等带 path 参数的工具都有）。 */
      file?: string;
      result?: string;
      error?: string;
      diffStat?: { added: number; removed: number };
      /** 展示用 diff 文本（主进程已按上限裁剪）。 */
      diff?: string;
      /** 是否被裁剪（裁剪时必须告知，不能假装完整）。 */
      diffTruncated?: boolean;
      /** 裁剪前的总行数。 */
      diffTotalLines?: number;
    }
  | { type: "path-rewritten"; tool: string; from: string; to: string }
  | { type: "path-blocked"; tool: string; requested: string; reason: string }
  | { type: "shell-blocked"; tool: string; command: string; reason: string }
  | { type: "approval-request"; id: string; tool: string; target: string; diff?: string; external?: boolean; parentToolCallId?: string; matchedRule?: string; ruleOrigin?: import("../electron/core/rule-origin.ts").RuleOrigin; scopeName?: string; scopeProposal?: { scopeName: string; draft: string } }
  | { type: "browser-secret-input"; id: string; origin: string; method: string; timeoutMs: number; issuedAt: number }
  | { type: "browser-show"; url: string; threadId: string }
  | { type: "approval-resolved"; id: string; allowed: boolean; scope: "once" | "session" }
  | { type: "retry"; phase: "start" | "end" | "failed"; attempt: number; maxAttempts?: number; delayMs?: number; message: string }
  /**
   * agent 彻底停下（无自动重试 / 压缩 / 排队续跑）。
   *
   * 与 `turn_end` 的区别：一轮结束就发 `turn_end`，而这条是"真的不动了"。
   * 前端靠它把"转圈"收准确 —— 之前只能靠超时去猜，会出现「界面还在转
   * 但模型早就停了」的假活。
   */
  | { type: "settled"; aborted: boolean }
  /**
   * Pi SDK 的 steering / followUp 队列快照。
   *
   * `resolved` 是"上一次快照里还在、这次没了"的文本 —— 即刚被注入当前轮
   * 的消息。UI 靠它把「待送达」项换成消息流里的用户气泡，并给出真正生效
   * 的回执；不再用一次性 toast 假装"已插入"。
   */
  | {
      type: "queue-update";
      steering: string[];
      followUp: string[];
      resolved: Array<{ text: string; outcome: "delivered" | "handled" }>;
    }
  | { type: "snapshot"; snapshot: RuntimeSnapshot }
  /**
   * 旁注块：多 Agent 结果这类不属于某条 assistant 消息的产出。
   * 与主进程 RuntimeEvent 的 `notice` 一一对应（两处都要声明）。
   */
  | { type: "notice"; text: string }
  /** 多 Agent worker 的实时进度（旁路，不占对话正文）。 */
  | {
      type: "agent-progress";
      traceId: string;
      kind: "start" | "tool" | "text" | "end";
      workerId: string;
      title?: string;
      tool?: string;
      arg?: string;
      phase?: "start" | "end";
      ok?: boolean;
      error?: string;
      delta?: string;
    }
  | { type: "turn-end" }
  /**
   * 压缩事件。
   *
   * `failed` 必须与主进程同步（`electron/pi-runtime.ts` 的同名联合类型）——
   * 两处各写一份是既有约定，漏一处会让类型检查放过、运行时拿到 undefined，
   * 于是失败压缩在界面上仍显示"已压缩"。
   */
  | {
      type: "compaction";
      phase: "start" | "end";
      reason: string;
      tokensBefore?: number;
      tokensAfter?: number;
      failed?: boolean;
      errorMessage?: string;
    }
  | { type: "context"; tokens: number | null; window: number; percent: number | null }
  | { type: "stats"; userMessages: number; assistantMessages: number; toolCalls: number }
  | { type: "error"; message: string };

export interface ToolSnapshot {
  name: string;
  description: string;
  /** 是否向模型声明（Pi 的真实 active loadout）。 */
  active: boolean;
  /** 路径是否被约束在会话目录内。 */
  isolated: boolean;
  calls: number;
  /** 来源：builtin / connector / mcp / custom（来自 sourceInfo.kind 归一）。 */
  source: string;
  /** 分类后的来源（tool-policy 判定，含 MCP server 拆分）。 */
  toolSource: "builtin" | "connector" | "mcp" | "custom";
  /** MCP 服务器名（toolSource === "mcp" 时才有）。 */
  server?: string;
  /** 能力等级：决定要不要审批。 */
  capability: "readonly" | "additive" | "destructive";
  /** 暴露方式：direct 常驻 / deferred 按需 / hidden 隐藏。 */
  exposure: "direct" | "deferred" | "codemode" | "hidden";
  /** 是否访问外部世界。 */
  openWorld: boolean;
}

export interface ModelSnapshot {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  hasAuth: boolean;
}

export interface ConversationSnapshot {
  id: string;
  path: string;
  files: number;
  updatedAt: string;
  active: boolean;
  /** 显示名。用户改过名时优先于第一条消息；空会话没有标题，UI 才回落到日期。 */
  title?: string;
  /** 最近一条用户或助手正文，供悬停预览。 */
  preview?: string;
  /** 为真表示 title 来自用户改名，而不是首条消息。 */
  titleCustom?: boolean;
  /** 侧栏状态点。来自会话目录里的标记，不靠当前窗口猜别的会话。 */
  activity?: "running" | "confirming" | "done";
}

export interface GuardProbeResult {
  tool: string;
  input: string;
  /** approval = 会话外路径，需用户在审批卡上确认后执行。 */
  kind: "pass" | "rewrite" | "block" | "approval";
  path?: string;
  reason?: string;
}

export interface TraceRecord {
  ts: string;
  /**
   * `thinking` 只有元数据（段数/字数/耗时），没有推理原文 ——
   * 原文刻意不落盘，见 electron/pi-runtime.ts 的 flushThinkingTrace()。
   */
  type: "tool" | "blocked" | "prompt" | "error" | "compaction" | "thinking";
  tool?: string;
  requested?: string;
  resolved?: string;
  ok?: boolean;
  blocked?: boolean;
  reason?: string;
  message?: string;
  durationMs?: number;
  sessionId?: string;
  tenantId: string;
  conversationId: string;
}

/** 历史消息（从 session 文件回读）。与事件流互补：事件流只覆盖本次进程。 */
export interface HistoryMessage {
  /**
   * `thinking` 是推理段原文（来自 Pi 自己的 session 文件，不是 trace.jsonl）。
   * 回填后渲染成可折叠 ProcessBlock，与实时流一致。
   */
  kind: "user" | "assistant" | "tool" | "notice" | "thinking";
  text?: string;
  tool?: { name: string; arg?: string; ok?: boolean; result?: string; file?: string };
  at?: string;
}

/** 可用技能（Pi 资源加载器的扫描结果）。 */
export interface SkillInfo {
  name: string;
  description: string;
  file: string;
  modelMayInvoke: boolean;
  /** 只有应用自己安装的技能可在界面删除。内置和项目技能只读。 */
  removable: boolean;
}

/** 后台任务快照（与主进程 BackgroundTask 结构一致，前端只读）。 */
export interface BackgroundTaskSnapshot {
  id: string;
  command: string;
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  logFile: string;
  /** 输出尾部（最多 8KB），详情预览用。 */
  tail: string;
  bytes: number;
  error?: string;
  /** 工作目录（续跑回到原目录）。 */
  cwd?: string;
  /** 若本任务是对另一任务的续跑，指向被续跑任务的 id。 */
  retriedOf?: string;
}

/** `!` 命令的执行结果。output 已同时包含 stdout 与 stderr（按到达顺序）。 */
export type ShellResult =
  | { ok: true; output: string; exitCode: number | null; truncated: boolean; durationMs: number }
  | { ok: false; error: string };

/** MCP 服务器（读自 agentDir/mcp.json，配置里写了什么就是什么）。 */
export interface McpServerInfo {
  name: string;
  kind: "stdio" | "http";
  /** stdio 显示命令行，http 显示 URL。 */
  target: string;
  exposure: string;
  enabled: boolean;
  /** 校验失败时的原因（一个写坏不该让整张表消失）。 */
  error?: string;
}

export interface RuntimeSnapshot {
  workspace: string;
  trust: TrustLevel;
  /**
   * 是否真的能跑（session + 模型注册表 + 固定模型三者齐备）。
   *
   * 不要用 `workspace` 判断"可以发请求了"——它是算出来的，
   * runtime 一构造就有值，而模型可能还没就绪。
   */
  runtimeReady?: boolean;
  session: { id: string; file?: string; name?: string } | null;
  model: ModelSnapshot | null;
  gateway: { providerId: string; model: string; baseUrl: string } | null;
  tools: ToolSnapshot[];
  stats: {
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
  } | null;
  context: { tokens: number | null; window: number; percent: number | null } | null;
  forkPoints: Array<{ entryId: string; text: string }>;
  trace: { file: string; count: number };
  persona: string;
  /** 当前会话 id（会话绑定专家、徽标等 UI 状态的权威来源）。与主进程 RuntimeSnapshot 镜像。 */
  conversationId: string;
  /** 当前项目 id。空表示这条会话没有项目归属。 */
  projectId?: string;
  bash: "blocked" | "unrestricted";
  /**
   * 真实启动就绪（session + 模型运行时都就绪）。
   *
   * 不要用 `workspace` 判断 —— 它由 tenantId/conversationId 算出来，
   * runtime 一构造就有值，那时 start() 可能刚跑一半。
   */
  ready: boolean;
}

/** 智能体配置 = 工具集 + 信任级别 + 画像。三项都真实生效（没有 model 字段）。 */
export interface AgentPreset {
  id: string;
  name: string;
  desc: string;
  tools: string[];
  trust: TrustLevel;
  persona: string;
  builtIn: boolean;
  tone: "blue" | "violet" | "green" | "amber";
  /** 技能域（专家卡片分类标签 + 技能过滤），与主进程 settings-store 同名同义。 */
  domains?: string[];
  /** 这个专家自己沉淀的技能目录名。空 = 还没长出自己的技能。 */
  ownedSkills?: string[];
}

export interface WorkspaceStats {
  root: string;
  totalBytes: number;
  totalFiles: number;
  buckets: Array<{ key: string; label: string; bytes: number; files: number; cleanable: boolean; hint: string }>;
}

export interface ContextBreakdown {
  total: number | null;
  window: number;
  percent: number | null;
  buckets: Array<{ key: string; label: string; tokens: number; count: number; approximate: boolean }>;
  messageCount: number;
  toolResultCount: number;
  compactionCount: number;
}

/**
 * 凭据诊断视图（镜像 `electron/core/credential-status.ts` 的 CredentialStatus）。
 *
 * ⚠️ 与主进程是镜像关系，改字段必须两处同步 —— 不一致的症状是
 * 向导里某个分支永远走不到，而不会有类型报错。
 */
export type CredentialStatusView =
  | {
      kind: "ok";
      providerId: string;
      model: string;
      baseUrl: string;
      source: "settings" | "env" | "env-local";
    }
  | { kind: "no-gateway"; message: string; action: "open-setup" }
  | {
      kind: "partial-gateway";
      message: string;
      missing: Array<"baseUrl" | "apiKey" | "model" | "providerId">;
      action: "complete-form";
    }
  | { kind: "unreachable"; message: string; detail?: string; action: "check-url" }
  | {
      kind: "rejected";
      message: string;
      httpStatus?: number;
      detail?: string;
      action: "replace-key" | "top-up";
    };

/** `credentialStatus()` 的完整返回。 */
export interface CredentialReport {
  status: CredentialStatusView;
  form: {
    baseUrl: string;
    model: string;
    providerId: string;
    api: ProviderApi;
    hasKey: boolean;
    /** 只有前 6 位 —— 让用户确认是哪把 key，但不回传全文。 */
    keyHint: string;
    sources: Record<"baseUrl" | "apiKey" | "model" | "providerId",
      "settings" | "env" | "env-local" | null>;
    /** 多项来自不同位置时为 true（界面要提示"注意改哪一处"）。 */
    mixed: boolean;
    /**
     * 本机端点（127.0.0.1 / localhost / host.docker.internal）。
     * 这类端点不校验 key，界面应提示"随便填个占位值"而不是要求真 key。
     */
    isLocal?: boolean;
  };
  settingsPath: string;
  probe?: GatewayProbeResult;
}

export interface Settings {
  tenantId: string;
  conversationId: string;
  trust: TrustLevel;
  activeAgentId: string;
  agents: AgentPreset[];
  /** 会话绑定专家（会话 id → 预设 id）。与主进程 Settings 镜像；普通对话缺省 coding 底座。 */
  conversationAgents: Record<string, string>;
  /** 授权范围（范围闸）：scopes + 会话绑定。与主进程 Settings 镜像；缺省 = 无范围闸。 */
  engagement?: import("../electron/core/scope-gate.ts").EngagementScope;
  /** 用户自建业务域（显示名）。与出厂分类并排出现在分类行与专家编辑表单。 */
  customDomains: string[];
  /** 技能域归属用户覆盖（技能名/目录名 → 域显示名）。frontmatter domain: 之下、出厂索引之上。 */
  userSkillDomainIndex: Record<string, string>;
  /** 专家团（多个专家接力）。渲染层创建，与专家同文件持久化。 */
  expertTeams?: Array<{ id: string; name: string; desc: string; members: string[]; createdAt: string }>;
  /** 可交出的审计报告（ADR-0013 P0）。默认关；开启必须带用户选的本地目录。 */
  proofExport?: { enabled: boolean; dir: string };
  /** 本地脱敏代理（ADR-0013 P0）。默认关；开启后请求出网关前替换敏感面。 */
  redactProxy?: { enabled: boolean; exemptPatterns?: string[] };
  /** 技能飞轮（ADR-0013 P1）。默认关；开启后库满自动归档低价值技能。 */
  skillFlywheel?: { enabled: boolean; budget?: number };
  /** 复杂任务工作图。默认关；开启后工作模式里才会出现「图」。 */
  workGraphEnabled?: boolean;
  /** 模型网关覆盖（设置页写入；优先级高于 .env.local / 环境变量）。null = 清空回落。 */
  gateway?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api?: ProviderApi;
  } | null;
  /** 训练服务配置（训练数据面板的云端第三层）。密钥只存主进程，面板请求拿不到。null = 清空。 */
  trainingService?: {
    baseUrl: string;
    apiKey: string;
    model?: string;
  } | null;
  /** 长期记忆注入开关（记忆文件在租户工作区 memory/MEMORY.md）。 */
  memoryEnabled?: boolean;
  /** 自动记忆萃取开关（默认关；开启后每轮结束异步萃取一次）。 */
  memoryAutoExtract?: boolean;
  /** 技能沉淀审批（默认开；关掉后重复做法直接安装）。 */
  skillWriteApproval?: boolean;
  /** 用户自定义模型库（可多端点，一键切换）。 */
  models?: CustomModel[];
  /** 会话级模型覆盖（会话 id → 网关配置）。命中后该会话不随全局 gateway 切换。 */
  conversationModels?: Record<string, {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api?: ProviderApi;
  }>;
  /**
   * 用户写明的备用模型链（不含当前选中项）。
   * 空 / 缺省 = 失败不换路。界面整份保存时必须带上，否则会把主进程里的链洗掉。
   */
  fallbackChain?: Array<{ providerId: string; model: string }>;
  /** 命名路由组与当前生效组；空 / 缺省 = 只用 fallbackChain。 */
  routeGroups?: RouteGroupView[];
  activeRouteGroupId?: string;
  /** 安全中心配置（与 electron/core/security-center.ts 的 SecurityConfig 镜像）。 */
  security?: SecurityConfigView;
  ui: {
    navOpen: boolean;
    inspectorOpen: boolean;
    compact: boolean;
    /**
     * 对话展示密度：`flat` / `command-first` / `fully-folded`。
     *
     * 可选 —— 旧版本设置文件里没有这个字段，读到时按默认值处理
     * （见 `density.ts` 的 `normalizeDensity`，它负责把脏值也归一）。
     */
    density?: "flat" | "command-first" | "fully-folded";
    /**
     * 执行中追加消息的方式：
     * · `steer`（缺省）= 挂在当前轮，不另开一轮；这一批工具结束后注入，
     *   若那一轮已经收尾，主进程会接着开新一轮把它读进去；
     * · `queue` = 排队等本轮结束再自动发出，可逐条撤销。
     */
    steerMode?: "steer" | "queue";
  };
}

/** 安全规则（镜像 SecurityRule）。 */
/**
 * 出网路由（镜像主进程的 EgressRoute）。
 *
 * `inspect` 需要 TLS 终结能力，当前**未实现**：选中它的规则会被
 * 明确拒绝而不是静默降级 —— 界面文案必须如实写"未实现"，不能让
 * 用户以为勾上就有内容检查。
 */
export type EgressRouteView = "tunnel" | "inspect";

export interface SecurityRuleView {
  id: string;
  action: "allow" | "ask" | "deny";
  pattern: string;
  note?: string;
  /** 仅网络规则有意义；缺省按 tunnel（不解密）。 */
  route?: EgressRouteView;
}

/** 沙箱模式。'seatbelt' 只在 macOS 上真正可用（主进程内探测）。 */
export type SandboxMode = "off" | "docker" | "seatbelt" | "bwrap";

/** 沙箱配置（镜像 SandboxConfig）。 */
export interface SandboxConfigView {
  mode: SandboxMode;
  image: string;
  shell: "sh" | "bash";
  allowNetwork: boolean;
  /** 域名级出网裁决（容器的 LocalProxy）。 */
  egress: {
    enabled: boolean;
    default: "deny" | "allow";
    rules: SecurityRuleView[];
  };
  /** 会话目录之外的附加挂载（per-op 授权）。 */
  mounts: Array<{
    path: string;
    target?: string;
    read: boolean;
    write: boolean;
    delete: boolean;
    note?: string;
  }>;
  /** 进程策略（环境裁剪，非调用拦截）。 */
  process: { enabled: boolean; allowed: string[]; denied: string[] };
  memoryMB: number;
  cpus: number;
  pidsLimit: number;
  timeoutSec: number;
  failClosed: boolean;
}

/** 沙箱真实探测结果（主进程实际跑 probeDocker + probeImage + seatbelt `--check`）。 */
export interface SandboxProbe {
  docker: { ok: boolean; version?: string; error?: string };
  /**
   * seatbelt 可用性。
   *
   * 必须来自**实际 apply 探测**而不是"平台是 darwin 就算可用"：
   * 能否 apply 取决于主进程是否已在别的沙箱里（实测从受限父进程
   * 一律 126）。所以这是个运行时结论，`error` 里带的就是真实原因。
   */
  seatbelt: { ok: boolean; error?: string };
  /**
   * bwrap 可用性（Linux）。
   *
   * 同样来自实际探测：装了但 user namespace 未启用时 `--version` 正常、
   * 真跑就失败。`error` 里带的是真实原因与开 userns 的提示。
   */
  bwrap: { ok: boolean; error?: string };
  image: string;
  imagePresent: boolean;
  mode: SandboxMode;
  isolation: string;
}

/** 安全中心配置（镜像 SecurityConfig）。 */
export interface SecurityConfigView {
  enabled: boolean;
  behaviorReview: boolean;
  injectionProtection: boolean;
  sensitiveProtection: boolean;
  deleteProtection: boolean;
  batchDeleteThreshold: number;
  unmatchedDelete: "ask" | "allow" | "deny";
  /** 并行写仓库强制隔离（多会话治理 P3 后行项，默认 off）。 */
  parallelWriteIsolation?: boolean;
  commandRules: SecurityRuleView[];
  fileRules: SecurityRuleView[];
  networkRules: SecurityRuleView[];
  autoBackup: { enabled: boolean; totalCapMB: number; fileCapMB: number };
  sandbox?: SandboxConfigView;
}

/**
 * 多层记忆面板数据。
 *
 * 四层：working（本轮上下文，不落盘）/ semantic（MEMORY.md）
 *      / user（USER.md）/ episodic（diary，只读回看不注入）。
 * 这里暴露的是其中**可审阅的两层** + 萃取状态。
 */
/**
 * 一条待人工过目的记忆（可能过期）。
 *
 * 与 `memoryCuration()` 的返回一一对应。`canAct=false` 的条目
 * 仍然会出现在列表里（它确实在过期，用户有权知道），但按钮必须置灰：
 * 点了才报错会让用户以为是网络问题，反复点。
 */
/**
 * 一次压缩的净收益（与 compaction-payoff.ts 的 CompactionPayoff 对应）。
 *
 * 全部来自真实事件与落盘条目，不做估算。拿不到的项为 null。
 */
/**
 * 一次压缩的信息损失构成（与 compression-loss.ts 对应）。
 *
 * 全部可精确核算：三类信息流向分别统计字符数，不含任何主观评分。
 */
export interface CompressionLoss {
  /** 切点之后原样保留（零损失）。 */
  verbatim: { tokens: number; note: string };
  /** 切点之前经摘要（会丢细节）。 */
  summarized: {
    sentChars: number;
    originalChars: number;
    lostBeforeSummaryChars: number;
    summaryChars: number | null;
    /** 压缩比。**不是保真度** —— 只说明压了多少，不说明丢得重不重要。 */
    summaryRatio: number | null;
    note: string;
  };
  /** 连摘要模型都看不到的内容（可精确计数）。 */
  dropped: {
    thinkingChars: number;
    toolResultOverflowChars: number;
    imageCount: number;
    truncatedToolResults: number;
    notes: string[];
  };
}

/**
 * L1 修剪的可观测状态。
 *
 * `last.reason` 是这里最重要的一项：它回答"为什么这次没清理"。
 * 少了它，用户开了开关发现没变化会以为坏了 —— 而实际是判据
 * 正确地拒绝了亏本的修剪。
 */
export interface PruneInfo {
  enabled: boolean;
  options: { keepRecent: number; maxCharsPerResult: number } | null;
  last: {
    at: string;
    cleared: number;
    softTrimmed: number;
    savedTokens: number;
    reason: string;
    messageCount: number;
  } | null;
  cache: { lastCacheRead: number; msSinceLastResponse: number | null; ttlMs: number | null };
  error?: string;
}

/**
 * L2 阈值主动压缩的状态。
 *
 * `last.reason` 与 L1 同理：它回答"这次为什么压 / 为什么没压"。
 * 少了它，用户看到会话从不压缩时无法区分「没到阈值」「冷却中」
 * 「没有实质新内容」这三种完全不同的情况。
 */
export interface ProactiveCompactInfo {
  /** 当前触发百分比（0 = 关闭）。 */
  thresholdPct: number;
  last: {
    at: string;
    compacted: boolean;
    tokens: number;
    window: number;
    triggerAt: number;
    effectivePct: number;
    reason: string;
  } | null;
  /** 上次真正压缩完成的时间（null = 从未压过）。 */
  lastCompactAt: string | null;
  /** 运行时是否在位（未开会话时只有落盘阈值）。 */
  running?: boolean;
  error?: string;
}

export interface PayoffItem {
  /** 压缩原因（manual / threshold / overflow …）。 */
  reason: string;
  /** 账面腾出的 token。 */
  reclaimedTokens: number | null;
  /** 摘要请求花掉的 token（这笔开销原本完全不可见）。 */
  summaryCostTokens: number | null;
  /** 重读填回去的 token。 */
  recallCostTokens: number | null;
  /** 净收益 = 腾出 − 摘要成本 − 重读成本。 */
  netTokens: number | null;
  /** 净收益占腾出量的比例（负值 = 得不偿失）。 */
  netRatio: number | null;
  /** 保留率参考值（**不是质量指标**，只用于发现极端异常）。 */
  retentionRef: number | null;
  durationMs: number | null;
  worthIt: boolean;
  summary: string;
  /** 明确写出的"无法测量"清单。 */
  notMeasurable: string[];
}

export interface CurationItem {
  text: string;
  domain: string;
  path: string;
  days: number | null;
  level: "unknown" | "fresh" | "aging" | "stale";
  confirmed: boolean;
  /**
   * 衰减引用得分（null = 无召回数据）。低分 + 过期 = 最该先过目：
   * 时间说旧了、使用说没用。排序已按它优先，界面可不展示。
   */
  recallScore: number | null;
  /** 能否唯一定位并操作（无路径 / 归一化撞车 → false）。 */
  canAct: boolean;
}

export interface MemoryInfo {
  /** semantic 层：文件路径 / 是否存在 / 内容 / 注入开关。 */
  path: string;
  exists: boolean;
  content: string;
  enabled: boolean;
  /** user 层（USER.md）路径与内容。 */
  userPath: string;
  userContent: string;
  /** 两层各自的条目数（按 markdown 条目算，不是行数）。 */
  semanticCount: number;
  userCount: number;
  /** 自动萃取开关与上次萃取结果。 */
  autoExtract: boolean;
  lastExtractAt: number | null;
  lastExtractOps: number;
  /** 当前智能体的记忆域（空 = 只用通用层）。可选：老后端不返回。 */
  domains?: string[];
  /** 当前实际读取的全部记忆文件（域文件 + 通用层）。 */
  sources?: Array<{ domain: string; path: string; exists: boolean; count: number }>;
  /**
   * 注入预算状态。`truncated` 为真时界面必须显示"省略了几条、去哪看"，
   * 否则用户只会觉得"我的记忆丢了"。可选：老后端不返回。
   */
  budget?: { limitBytes: number; usedBytes: number; total: number; kept: number; truncated: boolean };
  /**
   * 新鲜度分布。过期事实与新鲜事实在文本上一模一样，只有时间能区分 ——
   * 界面不显示这个数，用户就不会去清理过期条目。可选：老后端不返回。
   */
  freshness?: { fresh: number; aging: number; stale: number; unknown: number; metaPath: string };
}

/** 用户自定义的模型条目（OpenAI 兼容端点）。 */
export type ProviderApi = "openai-completions" | "anthropic-messages";

export interface CustomModel {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId: string;
  /** 缺省 OpenAI 兼容。 */
  api?: ProviderApi;
}

/** 路由组（L1）：失败后按策略选备用，不改主路。 */
export interface RouteGroupView {
  id: string;
  name: string;
  strategy: "ordered" | "rotate" | "least-used" | "usage" | "fastest";
  members: Array<{ providerId: string; model: string }>;
  enabled: boolean;
  template?: string;
}

export interface AppEnv {
  appVersion: string;
  electron: string;
  node: string;
  chrome: string;
  platform: string;
  userData: string;
}

export interface FileNodeDTO {
  name: string;
  kind: "dir" | "file";
  size?: number;
  children?: FileNodeDTO[];
}

export type ReadFileResult =
  | { ok: true; path: string; content: string; size: number; truncated: boolean }
  | { ok: false; error: string };

/** 轨迹事件（只读投影，与 electron/plugins/enterprise/trajectory.ts 镜像）。 */
export interface TrajectoryEvent {
  seq: number;
  type: string;
  at: string;
  tool?: string;
  callId?: string;
  summary?: string;
  /**
   * ⚠️ `pending` 的唯一语义是「**正在进行中**」（渲染成琥珀色脉冲）。
   * 不要用它表达"中性信息 / 非结论" —— 那会让面板出现一批永远不结束的
   * 条目。中性、已定论的信息用 `ok`，靠 `type` 区分性质。
   */
  status?: "ok" | "fail" | "blocked" | "pending";
  detail?: string;
  truncated?: boolean;
  durationMs?: number;
}

export interface TrajectoryView {
  events: TrajectoryEvent[];
  summary: { total: number; toolCalls: number; failures: number; blocked: number };
}

/** 逐请求 token 用量（与主进程 TrajectoryRequestUsage 镜像）。 */
export interface TrajectoryRequestUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: number;
}

/** 一次 assistant 响应的请求级事实。 */
export interface TrajectoryAssistantRequest {
  turn: number;
  at: string;
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  usage?: TrajectoryRequestUsage;
}

/** 一段思考原文（session 里的 thinking content）。 */
export interface TrajectoryThinkingBlock {
  turn: number;
  at: string;
  text: string;
  truncated?: boolean;
}

/** 一条工具结果全文（session 里的 toolResult message）。 */
export interface TrajectoryToolResultBlock {
  turn: number;
  at: string;
  toolCallId: string;
  isError: boolean;
  text: string;
  truncated?: boolean;
}

/**
 * 轨迹深度详情 —— 对齐 deepseek-harness Trajectory 检查器的数据面。
 *
 * trace.jsonl 只有元数据；thinking 原文、工具结果全文、逐请求 usage、
 * 系统提示词都存在 Pi session 里（sessionManager.getBranch()）。
 * 打开轨迹时取一次，展开详情时按类型就地查。
 */
export interface TrajectoryDeepView {
  /** 当前生效的系统提示词全文。 */
  systemPrompt: string | null;
  /** 命名 section（画像/记忆等注入块）。 */
  systemSections: Record<string, string> | null;
  /** 工具清单。 */
  toolsAdded: Array<{ name: string; description?: string }> | null;
  assistantRequests: TrajectoryAssistantRequest[];
  thinkingBlocks: TrajectoryThinkingBlock[];
  toolResults: TrajectoryToolResultBlock[];
  sessionFile: string | null;
}

/** 安装前审查的一条结论。 */
export interface AuditFinding {
  rule: string;
  severity: "block" | "warn" | "info";
  message: string;
  line?: number;
  snippet?: string;
}

/** 审查结果：verdict 决定能不能装。 */
export interface AuditResult {
  verdict: "pass" | "needs-confirm" | "blocked";
  findings: AuditFinding[];
  capabilities: {
    network: string[];
    filesystem: boolean;
    shell: boolean;
    credentials: boolean;
  };
}

/** MCP 探活结果（真实握手后拿到的工具清单）。 */
export interface McpProbeResult {
  ok: boolean;
  serverInfo?: { name?: string; version?: string };
  tools: Array<{
    name: string;
    description: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  }>;
  stage?: "spawn" | "initialize" | "tools-list" | "timeout";
  error?: string;
  stderrTail?: string;
  elapsedMs?: number;
}

/** 预演期间观察到的一次访问。 */
export interface ObservedAccess {
  kind: "read" | "write" | "network" | "spawn";
  target: string;
  count: number;
}

/** 权限预演结果。 */
export interface DryRunResult {
  ok: boolean;
  started: boolean;
  accesses: ObservedAccess[];
  divergence: {
    sensitivePaths: string[];
    internalHosts: string[];
    spawned: string[];
  };
  exitCode: number | null;
  stderrTail: string;
  elapsedMs: number;
  error?: string;
}

/* ── 安全中心 ── */

/** 与 electron/core/security-center.ts 的 SecurityAuditEntry 镜像（改主进程要同步这里）。 */
export interface SecurityAuditEntry {
  ts: number;
  kind: string;
  action: "blocked" | "allowed" | "asked" | "backup" | "masked";
  tool: string;
  detail: string;
  rule?: string;
}

/** 凭据摘要（**不含明文**）。 */
export interface SecretInfo {  owner: string;
  key: string;
  length: number;
  tail: string;
  updatedAt: string;
}

/**
 * 项目（会话的分组容器）。
 *
 * `root` 是**相对工作卷**的路径（`{tenant}/_projects/{id}`），不是绝对路径：
 * 工作卷根会因环境变量或新旧目录切换而变化，存绝对路径会在换卷后失效。
 *
 * `linkedDirs` 是外部真实代码目录，**只作只读参考**，不进项目根 ——
 * 否则等于给文件工具一条绕开会话隔离的捷径。
 */
export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  linkedDirs: string[];
  createdAt: string;
  updatedAt: string;
  /** 该项目的会话数（主进程算，避免渲染层用截断后的列表计数）。 */
  conversationCount: number;
}

export interface BrowserTabSummary {
  id: string;
  url: string;
  title: string;
  ownerThreadId: string | null;
  popup: boolean;
  openerTabId?: string;
  pendingOperations: number;
  loading: boolean;
}

export interface BrowserPanelState {
  enabled: boolean;
  tabs: BrowserTabSummary[];
  active: BrowserTabSummary | null;
}

/** 网关测试连通结果：真实发过一次最小请求，额度不足（402）会在这里显式报出来。 */
export interface GatewayProbeResult {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  endpoint: string;
  model: string;
  message: string;
  detail?: string;
}

export interface CerebroBridge {
  getAppVersion(): Promise<string>;
  env(): Promise<AppEnv>;
  chooseDirectory(opts?: { title?: string }): Promise<string | null>;
  openPath(p: string): Promise<void>;
  /** 在访达中定位这个文件，而不是打开它所在的目录。 */
  revealPath(p: string): Promise<void>;
  identity(): Promise<{ tenantId: string; conversationId: string; projectRoot?: string }>;

  /* ── 本机账户（ADR-0016） ──
   * 全部返回体都**不含** salt / hash：渲染层拿不到任何可用于离线爆破的材料。 */
  /** 账户摘要。`needsClaim` 为真时要走「认领存量数据」而不是「新建账户」。 */
  accountState(): Promise<AccountState>;
  createAccount(input: { name: string; password: string }): Promise<AccountMutation>;
  claimAccount(input: { name: string; password: string }): Promise<AccountMutation>;
  loginAccount(input: { id: string; password: string }): Promise<AccountMutation>;
  logoutAccount(): Promise<{ ok: boolean }>;
  renameAccount(input: { id: string; name: string }): Promise<AccountMutation>;
  changeAccountPassword(input: { oldPassword: string; newPassword: string; id: string }): Promise<{ ok: boolean; error?: string }>;
  deleteAccount(id: string): Promise<{ ok: boolean; error?: string }>;
  /** 密码强度即时提示。规则只在主进程有一份，避免前端后端漂移。 */
  checkAccountPassword(password: string): Promise<{ error: string | null }>;

  settings(): Promise<Settings>;
  saveSettings(patch: Partial<Settings>): Promise<Settings>;
  /**
   * 凭据诊断（首次运行向导的数据源）。
   *
   * `probe: true` 会真发一次最小请求判连通性；默认不发网络请求，
   * 只翻译"各来源里有没有值"。启动期调用一律用默认值 ——
   * 冷启动不该多等一个外部 RTT。
   */
  credentialStatus(opts?: { probe?: boolean }): Promise<CredentialReport>;

  /** 用传入的当前值直连网关测一次，不写设置、不影响运行中的会话。 */
  testGateway(cfg: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api?: ProviderApi;
  }): Promise<GatewayProbeResult>;

  /* ── 安全中心 ── */
  securityAuditList(limit?: number): Promise<SecurityAuditEntry[]>;
  securityAuditClear(): Promise<boolean>;
  securityAuditExport(): Promise<string | null>;
  backupDir(): Promise<string>;
  /** 沙箱能力真实探测。 */
  sandboxProbe(): Promise<SandboxProbe>;

  /* ── 内嵌浏览器面板（ADR-0011）── */
  browserCapability(): Promise<{
    main: {
      process: "main" | "session-host";
      inAppHost: boolean;
      inAppReason: string;
      externalConstructable: boolean;
      externalReason: string;
    };
    session: {
      process: "main" | "session-host";
      inAppHost: boolean;
      inAppReason: string;
      externalConstructable: boolean;
      externalReason: string;
      toolNames: string[];
      activeToolNames: string[];
    } | null;
  }>;
  browserState(threadId: string): Promise<BrowserPanelState>;
  browserOpen(payload: { threadId: string; url: string }): Promise<{ ok: boolean; tab?: BrowserTabSummary; error?: string }>;
  browserClose(payload: { threadId: string; tabId: string }): Promise<{ ok: boolean; closed?: boolean; error?: string }>;
  browserNavigate(payload: { threadId: string; tabId: string; url?: string; direction?: "back" | "forward" | "reload" }): Promise<{ ok: boolean; snapshot?: unknown; error?: string }>;
  browserTakeover(payload: { tabId: string; held: boolean }): Promise<{ ok: boolean }>;
  browserRect(rect: { x: number; y: number; width: number; height: number } | null): Promise<{ ok: boolean }>;
  browserSecretInput(payload: { id: string; value: string | null }): Promise<{ ok: boolean }>;

  fileRead(p: string, opts?: { userPick?: boolean }): Promise<{ ok: boolean; text?: string; lines?: number; path?: string; error?: string }>;
  /** PDF / Office 转成分页 PNG。转换失败时 error 说明原因，不返回空页假装成功。 */
  docPreview(p: string, opts?: { userPick?: boolean; requestId?: string }): Promise<{ ok: boolean; pages?: string[]; via?: string; error?: string }>;
  /** 转换阶段与耗时。requestId 与 docPreview 请求一致，避免切文件后旧事件串台。 */
  onDocPreviewProgress(fn: (p: DocPreviewProgress) => void): () => void;
  /** 把栏内要画的本地文件读成字节。渲染进程沙箱读不了应用目录外的 file://。 */
  readPreviewBytes(p: string): Promise<{ ok: boolean; data?: Uint8Array; mime?: string; error?: string }>;
  fileSave(payload: { path: string; content: string; expectedText?: string }): Promise<{ ok: boolean; path?: string; bytes?: number; error?: string }>;
  workspaceChanges(): Promise<{
    ok: boolean;
    workspace?: string;
    error?: string;
    changes?: {
      files: Array<{ path: string; status: string; added: number; removed: number }>;
      totalAdded: number;
      totalRemoved: number;
      hasUntracked: boolean;
    } | null;
  }>;
  openPreviewWindow(p: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 打开独立设置窗。tab / anchor 用来深链到某一分区、某一行。 */
  openSettingsWindow(target?: { tab?: string; anchor?: string }): Promise<{ ok: boolean; error?: string }>;
  /** 另一扇窗口改了设置并落盘。收到后重读，不要沿用打开前的镜像。 */
  onSettingsSaved(fn: () => void): () => void;
  onSettingsNavigate(fn: (target: { tab?: string; anchor?: string }) => void): () => void;
  broadcastAppearance(detail: { kind: "theme" | "font"; mode?: string; level?: number }): void;
  onAppearance(fn: (detail: { kind: "theme" | "font"; mode?: string; level?: number }) => void): () => void;
  /** 弹出独立窗口，看这条拦截规则来自哪。 */
  openRuleOrigin(origin: import("../electron/core/rule-origin.ts").RuleOrigin): Promise<{ ok: boolean; error?: string }>;
  /** 规则来源窗点「来源」时，把主窗口滚到对应设置项。 */
  focusRuleOrigin(target: { anchor: string; title?: string }): Promise<{ ok: boolean }>;
  onFocusRuleOrigin(fn: (target: { anchor: string; title?: string }) => void): () => void;
  panelTerminalStart(): Promise<{ ok: boolean; cwd?: string; reused?: boolean; error?: string }>;
  panelTerminalWrite(text: string): Promise<{ ok: boolean; error?: string }>;
  panelTerminalStop(): Promise<{ ok: boolean }>;
  onPanelTerminal(fn: (msg: { stream?: "out" | "err"; text?: string; code?: number | null; kind: "data" | "exit" }) => void): () => void;

  /* ── 定时任务 ── */
  schedulesList(): Promise<Array<{ id: string; name: string; prompt: string; tenantId: string; conversationId: string; trigger: { kind: string; at?: string; hour?: number; minute?: number; minutes?: number }; enabled: boolean; lastRunAt?: string; lastResult?: string; createdAt: string }>>;
  schedulesAdd(input: { name: string; prompt: string; tenantId: string; conversationId: string; trigger: Record<string, unknown> }): Promise<{ ok: boolean; entry?: unknown; error?: string }>;
  schedulesRemove(id: string): Promise<{ ok: boolean }>;
  schedulesSetEnabled(payload: { id: string; enabled: boolean }): Promise<{ ok: boolean }>;
  schedulesRunNow(id: string): Promise<{ ok: boolean; error?: string }>;
  schedulesHistory(limit?: number): Promise<Array<{ at: string; id: string; name: string; phase: string; result?: string; manual?: boolean }>>;
  schedulesNextRun(id: string): Promise<string | null>;
  /* ── 专家巡检 ── */
  pickDirectory(): Promise<string>;
  proofExport(conversationId?: string): Promise<{ ok: boolean; reportPath?: string; headHash?: string; tailHash?: string; events?: number; error?: string }>;
  skillFlywheel(): Promise<{ ok: boolean; total?: number; budget?: number; domainCounts?: Record<string, number>; archived?: Array<{ name: string; dirPath: string; archivedAt: string | null }>; candidates?: Array<{ name: string; action: string; reason: string; daysSinceHit?: number | null }>; summary?: string; error?: string }>;
  skillArchive(name: string): Promise<{ ok: boolean; dest?: string; error?: string }>;
  skillRevive(dirPath: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  expertsScan(): Promise<{ scannedAt: string; root: string; experts: Array<{ dir: string; name: string; desc: string; emoji: string; absPath: string; imported: boolean; matchedPresetId?: string }> }>;
  expertsImport(dir: string): Promise<{ ok: boolean; preset?: unknown; error?: string }>;

  start(opts: { tenantId?: string; conversationId?: string; trust?: TrustLevel; cwd?: string; projectId?: string }): Promise<
    | {
      ok: true;
      workspace: string;
      tenantId: string;
      conversationId: string;
      model?: string;
      viewedOnly?: boolean;
      /**
       * 目标会话接回的运行时是否还有没做完的事（真在跑 / 等确认）。
       * 切会话时用它恢复界面的执行态，避免历史回填把最后一轮画成「已完成」。
       */
      executing?: boolean;
    }
    | { ok: false; error: string; busySessions?: string[] }
  >;
  prompt(text: string, conversationId?: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** 执行中插话。空闲时返回 ok:false，不会静默排队。disposition 透传 SDK 原值。 */
  steer(text: string): Promise<
    | { ok: true; queued: boolean; disposition: "queued" | "handled" }
    | { ok: false; error: string }
  >;
  /** 撤回全部未送达插话，返回取回的原文供回填输入框。 */
  steerClear(): Promise<string[]>;
  taskHold(id: string, action: "pause" | "resume"): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** 停止本轮；restored 是被一起清掉的未送达插话（不回填就会凭空消失）。 */
  abort(): Promise<{ ok: true; skipped?: boolean; restored: string[] }>;
  /**
   * 停掉所有还在执行的会话，包括侧栏里当前没在看的那条。
   * 设置页换 Key 被「还有会话在执行」挡住时用，审批卡不动。
   */
  abortBusy(): Promise<{ ok: true; stopped: string[] }>;
  setThinkingLevel(level: string): Promise<{ ok: true; level: string } | { ok: false; error: string }>;
  thinkingLevel(): Promise<string | null>;
  compact(instructions?: string): Promise<{ ok: true } | { ok: false; error: string }>;
  undo(): Promise<{ ok: true; files: string[] } | { ok: false; error: string }>;
  /** 最近一次压缩实际下发的指令（界面展示 / 门禁取证）。 */
  compactInstructions(): Promise<{ instructions: string; explicit: boolean; domains: string[] }>;
  /** 最近一次压缩后重读的结果（null = 尚未发生过压缩）。 */
  compactRecall(): Promise<{
    at: string;
    picked: string[];
    skipped: Array<{ path: string; reason: string }>;
    estimatedTokens: number;
    budgetTokens: number;
    injected: boolean;
    error?: string;
  } | null>;
  setTrust(trust: TrustLevel): Promise<{ ok: true }>;
  /**
   * 自治度策略热更 —— **主进程侧生效**。
   *
   * 返回值带 sanitize 后的策略：主进程是唯一真相，UI 用它覆盖本地状态。
   * 保留 `ok:false` 分支是因为"运行时未启动"是真实可发生的（启动中/崩溃后）。
   */
  setPolicy(policy: unknown, opts?: { persist?: boolean }): Promise<{ ok: true; policy: unknown } | { ok: false; error: string }>;
  setWorkGraphMode(enabled: boolean): Promise<{ ok: true; enabled: boolean; rebound: boolean } | { ok: false; error: string }>;
  /** 读回主进程当前策略（含策略静默放行的统计）。 */
  getPolicy(): Promise<{
    policy: unknown;
    summary: string;
    allowed: Array<{ tool: string; count: number }>;
  }>;

  forkPoints(): Promise<Array<{ entryId: string; text: string }>>;
  navigate(entryId: string): Promise<{ ok: true } | { ok: false; error: string }>;

  snapshot(): Promise<RuntimeSnapshot | null>;
  /** 轨迹事件流（只读投影，回放/导出用）。 */
  trajectory(): Promise<TrajectoryView>;
  /** 轨迹深度详情（thinking 原文 / 工具结果全文 / 逐请求 usage / 系统提示词）。 */
  trajectoryDeep(): Promise<TrajectoryDeepView>;
  history(req?: { conversationId?: string; projectId?: string }): Promise<HistoryMessage[]>;
  skills(): Promise<SkillInfo[]>;
  /** 技能域过滤的真实结果（总数 / 保留 / 被隐去的条目 / 是否 fail-open）。 */
  skillFilterInfo(): Promise<{
    ok?: boolean;
    total: number;
    kept: number;
    dropped: string[];
    failOpen: boolean;
    domains: string[];
    available: Array<{ name: string; description: string; file: string }>;
    error?: string;
  }>;
  /** 切换当前智能体的技能域（空数组 = 不过滤）。 */
  setSkillDomains(domains: string[]):
    Promise<{ ok: boolean; skillDomains?: string[]; error?: string }>;
  searchHistory(query: string): Promise<{
    ok: boolean;
    error?: string;
    hits: Array<{ file: string; line: number; text: string }>;
  }>;
  /** 技能使用统计与淘汰建议（**跨会话聚合**，只给建议不删文件）。 */
  skillUsage(): Promise<{
    ok?: boolean;
    file: string;
    globalFile: string;
    summary: string;
    usages: Array<{
      name: string;
      hits: number;
      lastHitAt: string | null;
      passAfterHit: number;
      failAfterHit: number;
      contradicted: number;
    }>;
    candidates: Array<{
      name: string;
      hits: number;
      daysSinceHit: number | null;
      reason: string;
      action: string;
    }>;
    visible: number;
    sessionsScanned: number;
    truncated: boolean;
    error?: string;
  }>;
  memory(): Promise<MemoryInfo>;
  /** 已装插件的只读快照。空目录返回空数组，不是错误。 */
  pluginsList(): Promise<PluginStatusItem[]>;
  /** 插件面板列表（含审批状态）。abs 只对 approved 状态返回。 */
  panelsList(): Promise<PanelView[]>;
  /** 审批一个插件面板（记录 entry 的 sha256，更新即失效）。 */
  panelsApprove(pluginId: string, panelId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** 撤销面板审批（幂等，未批过也返回成功）。 */
  panelsRevoke(pluginId: string, panelId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** 面板数据通道：kind 白名单裁决在主进程，渲染层只透传信封。 */
  panelData(req: { pluginId: string; panelId: string; requestId: string; kind: string }): Promise<PanelDataResponse>;
  /** 面板事件订阅（零载荷信号）；返回退订函数。 */
  onPanelEvent(cb: (e: { name: string }) => void): () => void;
  /** 只改该插件的钩子开关。下次启动生效，不改钩子命令。 */
  setPluginHooks(id: string, enabled: boolean): Promise<{ ok: true; enabled: boolean; declared: number } | { ok: false; error: string }>;
  /** 记忆分域迁移：默认只出计划（dryRun），确认后才落盘。 */
  memoryMigrate(payload?: { dryRun?: boolean }): Promise<{
    ok: boolean;
    dryRun: boolean;
    summary: string;
    facts: Array<{ text: string; domain: string; matched: string[] }>;
    written: Array<{ domain: string; path: string; count: number }>;
    skipped: Array<{ domain: string; path: string; reason: string }>;
    error?: string;
  }>;
  memorySave(payload: { content: string; enabled: boolean }):
    Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 保存用户画像层（USER.md）。 */
  memorySaveProfile(payload: { content: string }):
    Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 手动触发一次自动萃取。 */
  memoryExtract(): Promise<{ applied: number; skipped: number }>;
  /** 自动萃取开关。 */
  memoryAuto(payload: { enabled: boolean }): Promise<{ ok: boolean; enabled: boolean }>;
  /** 技能沉淀审批。 */
  skillWriteApproval(payload: { enabled: boolean }): Promise<{ ok: boolean; enabled: boolean }>;
  /** 记忆注入预算（字节；0 或负数 = 不限）。 */
  setMemoryBudget(bytes: number): Promise<{ ok: boolean; bytes?: number; error?: string }>;

  /**
   * 记忆清理：列出需要人工过目的条目（aging + stale）。
   *
   * 刻意**没有**批量删除接口 —— 过期 ≠ 错误，逐条确认是设计约束。
   */
  memoryCuration(): Promise<{ items: CurationItem[]; total: number }>;
  /** 确认一条记忆仍然成立（只刷新人工确认时间，不改文本）。 */
  memoryConfirm(payload: { text: string }): Promise<
    { ok: true; confirmedAt: string } | { ok: false; error: string }
  >;
  /** 删除一条记忆（单条；服务端先备份整份文件）。 */
  memoryDelete(payload: { text: string }): Promise<
    | { ok: true; path: string; backup: string; removed: string }
    | { ok: false; error: string; matchCount?: number }
  >;
  /**
   * L1 轻量清理开关（默认关闭）。
   *
   * 关闭是有意的：实测无判据修剪每次都亏 —— 97 个真实会话里
   * 可省总量 15,935 tok，单会话最多 7,870，而缓存单次命中常达 13,000，
   * 打破缓存需省 ≥19,500，**满足门槛的会话 0 个**。
   */
  setContextPrune(payload: {
    enabled: boolean;
    keepRecent?: number;
    maxCharsPerResult?: number;
  }): Promise<{ ok: boolean; enabled?: boolean; info?: PruneInfo; error?: string }>;

  /** L1 状态：上次清理了什么、为什么没清理。 */
  contextPruneInfo(): Promise<PruneInfo>;

  /**
   * 读取 L1 的**持久化设置**（重启后仍在的那个值）。
   *
   * 为什么不能只看 `contextPruneInfo().enabled`：那个来自当前 runtime，
   * 未启动会话时恒为 false。而界面要展示的是"用户的选择"，两者不同源
   * 会让开关在未开会话时显示成关闭，用户以为丢了。
   */
  contextPruneSettings(): Promise<{
    enabled: boolean;
    keepRecent: number;
    maxCharsPerResult: number;
  }>;

  /**
   * L2 阈值主动压缩：到窗口这个百分比就把历史换成摘要。
   *
   * 与 L1 的区别：L1 只压工具结果体积（廉价、不调模型），压不住历史条数；
   * L2 才是给上下文装硬上限的那一层。0 = 关闭。
   */
  setProactiveCompact(payload: {
    pct: number;
  }): Promise<{ ok: boolean; pct?: number; info?: ProactiveCompactInfo; error?: string }>;

  /** L2 状态：当前阈值 + 最近一次判定的理由（为什么压 / 为什么不压）。 */
  proactiveCompactInfo(): Promise<ProactiveCompactInfo>;

  /**
   * 注入"本轮开始前闲置了多久"（毫秒，null = 恢复真实计时）。
   * 用于验证缓存过期降档，不必真等一小时。
   */
  setProactiveIdle(payload: { ms: number | null }): Promise<{ ok: boolean; error?: string }>;

  /**
   * 上下文预算：压缩阈值 + 压缩后重读预算。
   *
   * 两者都随模型窗口变化 —— 暴露出来是为了让"为什么压缩这么频繁"
   * "为什么只读回两个文件"能被解释，而不是让用户猜。
   */
  contextBudget(): Promise<{
    window: number;
    compaction: {
      reserveTokens: number;
      keepRecentTokens: number;
      triggerTokens: number;
      scaled: boolean;
      reason: string;
    } | null;
    /** SDK 自己读到的压缩设置（证明注入被采纳；null = 读不到）。 */
    sdk: { enabled: boolean; reserveTokens: number; keepRecentTokens: number } | null;
    recall: {
      budgetTokens: number;
      perFileTokens: number;
      maxFiles: number;
      spareTokens: number | null;
      adaptive: boolean;
      reason: string;
    } | null;
  }>;

  /**
   * 压缩净收益（单次 + 跨压缩趋势）。
   *
   * `notMeasurable` 里明确列出算不出来的东西（信息损失、质量）——
   * 不给"保留率分数"，因为那会给出错误的确定性。
   */
  contextPayoff(): Promise<{
    last: PayoffItem | null;
    trend: {
      count: number;
      totalReclaimed: number;
      totalNet: number;
      avgNet: number | null;
      summaryCostShare: number | null;
      verdict: string;
    } | null;
    history: PayoffItem[];
    /** 最近一次压缩的信息损失（null = 尚未压缩或无法核算）。 */
    loss: CompressionLoss | null;
  }>;
  diary(): Promise<{ path: string; exists: boolean; content: string }>;
  deleteConversation(id: string): Promise<{ ok: boolean; error?: string }>;
  /** 只改显示名，不改会话目录。 */
  renameConversation(id: string, title: string): Promise<{ ok: boolean; title?: string; error?: string }>;
  /** 把未归属会话搬进已有工作空间。 */
  moveConversation(id: string, projectId: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 另起一个进程打开同一个会话。 */
  openConversationWindow(id: string): Promise<{ ok: boolean; error?: string }>;

  /** 上下文用量分布（token 分项为估算，总量来自 SDK 真实值）。 */
  contextBreakdown(): Promise<ContextBreakdown | null>;

  /** 工作区空间占用（按类分，含可清理标记）。 */
  workspaceStats(): Promise<WorkspaceStats>;
  workspaceClean(key: string): Promise<{ ok: boolean; freedBytes?: number; error?: string }>;
  skillCreate(payload: { name: string; description: string }):
    Promise<{ ok: boolean; file?: string; error?: string }>;
  shell(command: string): Promise<ShellResult>;
  /**
   * 目标模式验证命令（宿主代跑）。
   *
   * 结果三态：exitCode 非空 = 命令跑完（0 达标 / 非 0 未达标）；
   * `errored: true` = 没跑起来（空命令/超时/工作区不可用），是"验不了"，
   * **不得**当未达标处理（LobeHub verify.ts 的硬规则）。
   */
  goalCheck(command: string): Promise<{
    exitCode: number | null;
    errored: boolean;
    reason: string;
    stdout: string;
    stderr: string;
    durationMs: number;
    rejected?: string;
  }>;
  /**
   * 观察式续跑记录（observe-only）：追加"如果续跑会重发什么"的审计条目。
   * **绝不触发执行**——真实续跑是下一步，要等这批记录证明判定可信。
   */
  goalObserveAppend(entry: {
    conversationId: string;
    objective: string;
    wouldRerun: Array<{ key: string; text: string; check: string | null; status: string }>;
    wouldRecheck: Array<{ key: string; text: string; check: string | null; status: string }>;
  }): Promise<{ at: string }>;
  goalObserveList(limit?: number): Promise<
    Array<{ at: string; conversationId: string; objective: string; wouldRerun: unknown[]; wouldRecheck: unknown[] }>
  >;
  chooseFiles(): Promise<string[]>;
  /**
   * 拖进来 / 粘进来的 `File` → 磁盘绝对路径。
   *
   * Electron 32 移除了 `File.path`，替代方案 `webUtils.getPathForFile` 只在
   * preload 可用，所以必须由主进程侧代取。不是磁盘文件（纯 JS 构造的
   * `File`）返回空串，调用方负责过滤。目录同样返回目录路径。
   */
  pathsForFiles(files: File[]): string[];
  /**
   * 把粘贴的图片写到会话目录，返回真实路径。
   *
   * 为什么必须落盘：模型工具只认路径（read 需要路径，路径守卫也按路径
   * 判断）。截图在剪贴板里只是 Blob，从来没有路径 —— 不落盘的话
   * 这张图对模型等于不存在。
   */
  savePastedImage(name: string, bytes: Uint8Array): Promise<{ ok: boolean; path?: string; error?: string }>;
  approve(id: string, decision: "allow" | "always" | "deny", conversationId?: string): Promise<{ ok: boolean }>;
  pendingApprovals(): Promise<Array<{ id: string; tool: string; command: string; matchedRule?: string; ruleOrigin?: import("../electron/core/rule-origin.ts").RuleOrigin; scopeName?: string; scopeProposal?: { scopeName: string; draft: string } }>>;
  /** 收件箱快照：全部会话的待决审批指针（P1）。条目只是指针，决策走 approve 单一路径。 */
  inboxList(): Promise<Array<{ convId: string; id: string; kind: "scope" | "command" | "file" | "network" | "other"; title: string; at: number; ageMs: number }>>;
  /** 收件箱「全部拒绝」：逐条转发，返回每条独立结果（审计各自留痕）。 */
  inboxDenyAll(convId: string): Promise<{ results: Array<{ id: string; ok: boolean }> }>;
  /** 订阅收件箱变更广播（不轮询），返回取消函数。 */
  onInboxUpdated(cb: () => void): () => void;
  /** 任务面板快照（P2）：跨会话后台任务 + 会话忙态 + 待决审批数。推送只当信号，状态以快照为准。 */
  tasksSnapshot(): Promise<{
    rows: Array<{
      convId: string; id: string; command: string;
      status: "running" | "done" | "failed" | "cancelled" | "interrupted";
      startedAt: number; endedAt: number | null; durationMs: number;
      exitCode: number | null; error?: string; bytes: number; cwd: string;
      retriedOf?: string; logFile: string; tail: string;
    }>;
    runningTotal: number;
    sessions: Array<{ convId: string; busy: boolean; waitingApprovals: number; runningTasks: number }>;
  }>;
  /** 停止一个后台任务：按会话路由，复用现有 cancelBackgroundTask。 */
  tasksCancel(convId: string, id: string): Promise<{ ok: boolean; error?: string }>;
  /** 订阅任务变更广播（不轮询），返回取消函数。 */
  onTasksUpdated(cb: () => void): () => void;
  /** 写冲突黄条（P3）：写类审批卡提示「仓库正被其他会话使用」。只提示不拦截。 */
  onApprovalHint(cb: (hint: { convId: string; id: string; text: string }) => void): () => void;
  /** /worktree <分支>：派生隔离工作区，返回路径（新会话绑定由 start({ cwd }) 完成）。 */
  worktreeCreate(branch: string): Promise<
    { ok: true; path: string; branch: string; repoRoot: string } | { ok: false; error: string }
  >;
  e2eHoldApproval?(command: string): Promise<{ ok: boolean; id?: string; error?: string }>;
  /** 测试环境才可用：走真实审批卡，等点击后再回判定。 */
  e2eGateAwait?(req: { tool: string; args: unknown }): Promise<{
    ok: boolean;
    outcome?: "allowed" | "blocked";
    reason?: string;
    mandates?: { live: number; revoked: number };
  }>;
  /** 门禁专用：把当前 runtime 标成真在跑，验证新建 runtime 的忙态保护。 */
  e2eHoldExecution?(on: boolean): Promise<{ ok: boolean; error?: string }>;
  /** 测试环境才可用：把技能挂到当前专家。 */
  e2eBindSkill?(name: string): Promise<{ ok: boolean; file?: string; expertId?: string; error?: string }>;
  e2eSeedSkillDraft?(input: {
    task: string;
    steps: string[];
    priorSuccesses: number;
    corrected: boolean;
  }): Promise<{ ok: boolean; name?: string; error?: string }>;

  /* 后台任务：起/列/取消/读日志。 */
  bgStart(command: string): Promise<
    | { ok: true; task: BackgroundTaskSnapshot }
    | { ok: false; error: string }
  >;
  bgList(onlyRunning?: boolean): Promise<BackgroundTaskSnapshot[]>;
  bgCancel(id: string): Promise<{ ok: boolean }>;
  bgRetry(id: string): Promise<
    | { ok: true; task: BackgroundTaskSnapshot }
    | { ok: false; error: string }
  >;
  bgLog(id: string): Promise<{ ok: boolean; content: string; truncated: boolean }>;

  /** 多 Agent 协作（模式 = agents）。 */
  multiAgent(req: {
    goal: string;
    topology?: "supervisor" | "peer" | "pipeline" | null;
    workerCount?: number;
    budgetMs?: number;
    /** 用户显式要求多智能体（agents 模式下发送即为显式）。 */
    explicitlyRequested?: boolean;
  }): Promise<{
    ok: boolean;
    summary: string;
    topology: string | null;
    details: Array<{
      title: string; ok: boolean; output?: string; error?: string;
      /** 该子任务的 token 用量（UI 可显示"这次花了多少"）。 */
      usage?: { totalTokens?: number };
    }>;
    unfinished: Array<{ title: string; reason: string }>;
    messageCount: number;
    error?: string;
    /** 本次协作的 traceId —— 用于把成本写回对应的 agent-run 块。 */
    traceId?: string;
    /**
     * 执行形态判定结果。
     *
     * `kind === "single"` 表示**系统判定不该拆**，此时 ok=false 且
     * topology=null —— UI 应改走普通对话，并把 reason 告诉用户。
     * 不要把它当成失败重试：那是产品决策，不是错误。
     */
    shape?: {
      kind: "single" | "subagent" | "multi-agent" | "peer";
      /** 为什么是这个形态（可直接给用户看）。 */
      reason: string;
      /** 成本倍数，对照单智能体（如 "3–10×"）。 */
      costFactor: string;
      /** 判为可拆时的依据；说不出依据就不该拆。 */
      basis?: string;
      /** 被否决的更重形态及原因。 */
      rejected?: Array<{ shape: string; why: string }>;
    };
  }>;
  /**
   * 检查点列表 —— 「回退」菜单的数据源。
   *
   * `hasCode` 区分「这一轮能否连代码一起退」：只改对话的轮次
   * （纯提问、没动文件）只能做 Restore conversation。
   */
  checkpoints(): Promise<{
    ok: boolean;
    error?: string;
    items: Array<{ entryId: string; codeId?: string; label: string; files: number; hasCode: boolean }>;
  }>;
  /** 回退到某个检查点。scope=code 只还原文件，conversation 只退对话。 */
  rewind(req: { entryId: string; scope: "both" | "code" | "conversation"; codeId?: string }): Promise<{
    ok: boolean;
    reason?: string;
    code?: {
      restored: string[];
      deleted: string[];
      skipped: Array<{ path: string; why: string }>;
      failed: Array<{ path: string; why: string }>;
    };
    conversation?: { rewound: boolean; editorText?: string; reason?: string };
  }>;
  mcpServers(): Promise<McpServerInfo[]>;
  saveMcpServer(name: string, cfg: unknown | null): Promise<{ ok: boolean; servers?: number; error?: string }>;
  mcpConfigPath(): Promise<string>;

  /* ── 安装：审查 → 探活 → 写配置 ── */
  auditInstall(req: {
    kind: "npm-package" | "local-script" | "skill";
    name: string; scriptPath?: string; packageSpec?: string;
  }): Promise<AuditResult & { secureCredStore: boolean }>;
  installMcp(req: {
    name: string; source: "npx" | "script"; packageSpec?: string; scriptPath?: string;
    args?: string[]; description?: string; requiredEnv?: string[];
    confirmed?: boolean; trust?: "trust-partial" | "full" | "partial";
  }): Promise<{
    ok: boolean; stage?: string; error?: string;
    audit?: AuditResult; probe?: McpProbeResult;
    tools?: string[]; configPath?: string;
  }>;
  uninstallMcp(name: string): Promise<{ ok: boolean; removedConfig: boolean; removedSecrets: number }>;
  probeMcp(req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[];
  }): Promise<McpProbeResult>;
  /** 权限预演：真的跑一遍并记录它碰了什么。 */
  dryRunMcp(req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[]; timeoutMs?: number;
  }): Promise<DryRunResult>;
  toolSecrets(owner?: string): Promise<SecretInfo[]>;
  setToolSecret(p: { owner: string; key: string; value: string }): Promise<{ ok: boolean; error?: string }>;
  credentialStoreSecure(): Promise<boolean>;
  confirmSkillDraft(confirmed: boolean): Promise<{
    ok: boolean;
    error?: string;
    file?: string;
    pendingInstall?: { name: string; markdown: string };
  }>;
  installSkill(req: {
    source: "generated" | "directory" | "git"; name: string;
    markdown?: string; directory?: string; repoUrl?: string; relPath?: string;
    confirmed?: boolean; trust?: "partial" | "full";
  }): Promise<{
    ok: boolean; stage?: string; error?: string;
    audit?: AuditResult; file?: string; needsRestart?: boolean;
    meta?: { name: string; description: string };
    candidates?: string[];
  }>;
  /** 扫描技能仓库：克隆 → 找技能 → 逐个审查（不安装）。 */
  scanSkillRepo(repoUrl: string): Promise<{
    ok: boolean;
    error?: string;
    skills: Array<{
      relPath: string;
      name: string;
      description: string;
      audit: AuditResult;
      needsShell: boolean;
      urls: string[];
    }>;
  }>;
  uninstallSkill(name: string, file?: string): Promise<{ ok: boolean; error?: string }>;
  previewShot(url: string): Promise<{ ok: boolean; error?: string; dataUrl?: string }>;
  models(): Promise<ModelSnapshot[]>;
  conversations(): Promise<ConversationSnapshot[]>;

  /* ── 项目（Project）── */
  projects(): Promise<ProjectInfo[]>;
  createProject(input: { name?: string; id?: string; linkedDirs?: string[] }): Promise<
    { ok: true; project: ProjectInfo } | { ok: false; error: string }
  >;
  updateProject(id: string, patch: { name?: string; linkedDirs?: string[] }): Promise<
    { ok: true; project: ProjectInfo } | { ok: false; error: string }
  >;
  /** 删项目：**只删记录不删目录**（目录里是用户真实产物）。 */
  deleteProject(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** 在项目下新建会话：只建目录，返回会话 id 后由调用方走 start 切换。 */
  newProjectConversation(projectId: string): Promise<
    { ok: true; conversationId: string; path: string } | { ok: false; error: string }
  >;
  projectMemory(projectId: string): Promise<
    { ok: true; text: string; path: string } | { ok: false; error: string }
  >;
  saveProjectMemory(projectId: string, text: string): Promise<{ ok: true } | { ok: false; error: string }>;
  setTools(names: string[]): Promise<{ ok: true; active: string[] } | { ok: false; error: string }>;
  applyPreset(preset: AgentPreset): Promise<
    { ok: true; activeTools: string[]; trust: TrustLevel; persona: string } | { ok: false; error: string }
  >;
  setPersona(persona: string): Promise<{ ok: true }>;
  setSessionName(name: string): Promise<{ ok: true }>;
  readFile(relPath: string): Promise<ReadFileResult>;
  guardProbe(): Promise<GuardProbeResult[]>;
  trace(limit?: number): Promise<TraceRecord[]>;
  exportSession(): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  filetree(root?: string): Promise<{ ok: true; root: string; tree: FileNodeDTO[] } | { ok: false; error: string }>;
  onEvent(cb: (e: RuntimeEvent) => void): () => void;
}

/**
 * 账户摘要（渲染层可见的部分）。
 *
 * **刻意的形状限制**：没有 salt、没有 hash、没有 token。渲染层是网页上下文，
 * 一旦把哈希送进来，理论上任何 XSS 都能把整台机器的账户哈希拖走去做离线爆破。
 * 校验只在主进程发生（见 `electron/core/accounts.ts`）。
 */
export type AccountSummary = {
  id: string;
  name: string;
  /** 磁盘目录名（`{ws}/<workspaceKey>/`）。迁移来的账户固定为 `local`。 */
  workspaceKey: string;
  cloud: { accountId: string; email: string; linkedAt: string } | null;
  createdAt: string;
};

export type AccountState = {
  users: AccountSummary[];
  activeUserId: string;
  lastUserId: string;
  /** 真 = 老用户升级：应该显示「认领现有数据」而不是「新建账户」。 */
  needsClaim: boolean;
  /** `"single-user"` 表示这份 users.json 是从旧的单用户形态认领来的。 */
  migratedFrom: string;
  /**
   * 企业租户部署：账户体系不参与，登录门直接放行。
   * 为 true 时 `users` 一定是空的，`tenantId` 是部署的租户。
   */
  tenantMode?: boolean;
  tenantId?: string;
  workspaceRoot: string;
};

export interface PluginStatusItem {
  id: string;
  name: string;
  loaded: boolean;
  issues: string[];
  skills: Array<{ dir: string; domain: string; loaded: boolean }>;
  mcp: Array<{ name: string; state: "deferred" }>;
  hooksDeclared: number;
  hooksEnabled: boolean;
}

/** 插件面板视图。state: unapproved（装了没批）/ approved（可注入）/ stale（有旧审批但文件变了）。 */
export interface PanelView {
  pluginId: string;
  pluginName: string;
  panelId: string;
  title: string;
  state: "unapproved" | "approved" | "stale";
  /** 仅 approved 返回；其余状态不给加载地址。 */
  abs: string | null;
}

/** 面板数据通道的响应信封（与 electron/core/panel-data.ts 同构，渲染层独立声明）。 */
export type PanelDataResponse =
  | { requestId: string; ok: true; data: unknown }
  | { requestId: string; ok: false; error: string };

export type AccountMutation =
  | { ok: true; account: { id: string; name: string; workspaceKey: string } | null }
  | { ok: false; error: string };

declare global {
  interface Window {
    cerebro?: CerebroBridge;
  }
}