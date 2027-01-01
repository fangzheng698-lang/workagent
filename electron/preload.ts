import { contextBridge, ipcRenderer, webUtils } from "electron";

/**
 * 安全加固 L1：e2e 后门方法只在测试环境挂载。
 * 生产环境不暴露这些能伪造审批/注入消息/崩溃宿主的入口 —— 主进程虽有
 * CEREBRO_E2E 二次校验，但 preload 层也收紧，减少攻击面枚举。
 * （preload 编译成 CJS，可安全读 process.env；见 AGENTS.md §2）
 */
const IS_E2E = process.env.CEREBRO_E2E === "1";

interface DocPreviewProgressPayload {
  file: string;
  stage: string;
  label: string;
  elapsedMs: number;
  timeoutMs?: number;
  attempt?: number;
  /** 首页 PNG 缓存路径；面板先画它，完整分页图到了再替换。 */
  preview?: string;
  requestId?: string;
}

/**
 * Renderer 能看到的**全部**能力。
 *
 * 这里刻意只有窄接口：发 prompt、中止、压缩、读事件、查快照。
 * 拿不到 session 对象、拿不到 SDK、拿不到 fs —— 隔离假设不依赖 Renderer 自律。
 *
 * 补充的这些查询方法（snapshot / conversations / read-file / trace …）
 * 全部是**主进程代劳再回传结果**：Renderer 仍然碰不到任何 Node API，
 * 也不会因为要显示"真实数据"而被迫打开 nodeIntegration。
 */
contextBridge.exposeInMainWorld("cerebro", {
  getAppVersion: (): Promise<string> => ipcRenderer.invoke("app:version"),
  env: (): Promise<{
    appVersion: string; electron: string; node: string; chrome: string; platform: string; userData: string;
  }> => ipcRenderer.invoke("app:env"),
  chooseDirectory: (opts?: { title?: string }): Promise<string | null> =>
    ipcRenderer.invoke("dialog:choose-directory", opts),
  openPath: (p: string): Promise<void> => ipcRenderer.invoke("shell:open-path", p),
  revealPath: (p: string): Promise<void> => ipcRenderer.invoke("shell:reveal-path", p),
  workspaceChanges: () => ipcRenderer.invoke("cerebro:workspace-changes"),
  openPreviewWindow: (p: string) => ipcRenderer.invoke("cerebro:open-preview-window", p),
  /** 独立设置窗。已开着就聚焦并切到指定分区，不叠第二个。 */
  openSettingsWindow: (target?: { tab?: string; anchor?: string }) =>
    ipcRenderer.invoke("cerebro:open-settings-window", target),
  onSettingsSaved: (fn: () => void) => {
    const handler = () => fn();
    ipcRenderer.on("cerebro:settings-saved", handler);
    return () => ipcRenderer.removeListener("cerebro:settings-saved", handler);
  },
  onSettingsNavigate: (fn: (target: { tab?: string; anchor?: string }) => void) => {
    const handler = (_e: unknown, target: { tab?: string; anchor?: string }) => fn(target);
    ipcRenderer.on("cerebro:settings-navigate", handler);
    return () => ipcRenderer.removeListener("cerebro:settings-navigate", handler);
  },
  /** 设置窗改了主题 / 字号后，让主窗口跟着变。localStorage 跨窗共享，这里只传事件。 */
  broadcastAppearance: (detail: { kind: "theme" | "font"; mode?: string; level?: number }) =>
    ipcRenderer.send("cerebro:appearance", detail),
  onAppearance: (fn: (detail: { kind: "theme" | "font"; mode?: string; level?: number }) => void) => {
    const handler = (_e: unknown, detail: { kind: "theme" | "font"; mode?: string; level?: number }) => fn(detail);
    ipcRenderer.on("cerebro:appearance", handler);
    return () => ipcRenderer.removeListener("cerebro:appearance", handler);
  },
  openRuleOrigin: (origin: {
    title: string; action: "ask" | "allow" | "deny"; source: string; anchor: string; spec?: string; scope?: string;
  }) => ipcRenderer.invoke("cerebro:open-rule-origin", origin),
  focusRuleOrigin: (target: { anchor: string; title?: string }) =>
    ipcRenderer.invoke("cerebro:focus-rule-origin", target),
  onFocusRuleOrigin: (fn: (target: { anchor: string; title?: string }) => void) => {
    const handler = (_e: unknown, target: { anchor: string; title?: string }) => fn(target);
    ipcRenderer.on("cerebro:focus-rule-origin", handler);
    return () => ipcRenderer.removeListener("cerebro:focus-rule-origin", handler);
  },
  panelTerminalStart: () => ipcRenderer.invoke("cerebro:panel-terminal:start"),
  panelTerminalWrite: (text: string) => ipcRenderer.invoke("cerebro:panel-terminal:write", text),
  panelTerminalStop: () => ipcRenderer.invoke("cerebro:panel-terminal:stop"),
  onPanelTerminal: (fn: (msg: { stream?: "out" | "err"; text?: string; code?: number | null; kind: "data" | "exit" }) => void) => {
    const onData = (_e: unknown, payload: { stream: "out" | "err"; text: string }) => fn({ ...payload, kind: "data" });
    const onExit = (_e: unknown, payload: { code: number | null }) => fn({ ...payload, kind: "exit" });
    ipcRenderer.on("cerebro:panel-terminal:data", onData);
    ipcRenderer.on("cerebro:panel-terminal:exit", onExit);
    return () => {
      ipcRenderer.removeListener("cerebro:panel-terminal:data", onData);
      ipcRenderer.removeListener("cerebro:panel-terminal:exit", onExit);
    };
  },

  identity: () => ipcRenderer.invoke("cerebro:identity"),

  /* ── 本机账户（ADR-0016）：没有账户就没有会话，故排在设置之前 ── */
  /** 账户摘要：列表 / 上次登录 / 是否该走「认领存量数据」。不含哈希与 salt。 */
  accountState: () => ipcRenderer.invoke("cerebro:account:state"),
  createAccount: (input: { name: string; password: string }) =>
    ipcRenderer.invoke("cerebro:account:create", input),
  /** 老用户升级：认领现有数据（workspaceKey 固定 local，复用现有会话目录）。 */
  claimAccount: (input: { name: string; password: string }) =>
    ipcRenderer.invoke("cerebro:account:claim", input),
  loginAccount: (input: { id: string; password: string }) =>
    ipcRenderer.invoke("cerebro:account:login", input),
  logoutAccount: () => ipcRenderer.invoke("cerebro:account:logout"),
  renameAccount: (input: { id: string; name: string }) =>
    ipcRenderer.invoke("cerebro:account:rename", input),
  changeAccountPassword: (input: { id: string; oldPassword: string; newPassword: string }) =>
    ipcRenderer.invoke("cerebro:account:change-password", input),
  deleteAccount: (id: string) => ipcRenderer.invoke("cerebro:account:delete", id),
  checkAccountPassword: (password: string) =>
    ipcRenderer.invoke("cerebro:account:check-password", password),

  settings: () => ipcRenderer.invoke("cerebro:settings"),
  saveSettings: (patch: Record<string, unknown>) => ipcRenderer.invoke("cerebro:settings:save", patch),
  /** 测试连通：拿表单当前值直连网关，不落盘、不改运行配置。 */
  testGateway: (cfg: Record<string, unknown>) => ipcRenderer.invoke("cerebro:gateway:test", cfg),
  credentialStatus: (opts?: { probe?: boolean }) => ipcRenderer.invoke("cerebro:credentials:status", opts),

  /* ── 安全中心：审计记录与备份目录 ── */
  securityAuditList: (limit?: number) => ipcRenderer.invoke("cerebro:security-audit:list", limit),
  securityAuditClear: () => ipcRenderer.invoke("cerebro:security-audit:clear"),
  securityAuditExport: () => ipcRenderer.invoke("cerebro:security-audit:export"),
  backupDir: () => ipcRenderer.invoke("cerebro:backup:dir"),
  /** 沙箱能力真实探测（docker / 镜像 / 隔离描述）。 */
  sandboxProbe: () => ipcRenderer.invoke("cerebro:sandbox:probe"),

  /** 启动 Pi Runtime。失败返回原始错误，不降级成"演示模式"。 */
  start: (opts: { tenantId?: string; conversationId?: string; trust?: "partial" | "full"; cwd?: string }) =>
    ipcRenderer.invoke("pi:start", opts),

  prompt: (text: string, conversationId?: string) => ipcRenderer.invoke("pi:prompt", text, conversationId),
  /** 执行中插话。空闲时主进程会拒绝，避免消息只排队不发送。 */
  steer: (text: string) => ipcRenderer.invoke("pi:steer", text),
  /** 撤回全部未送达插话，返回原文供回填输入框。 */
  steerClear: () => ipcRenderer.invoke("pi:steer:clear"),
  taskHold: (id: string, action: "pause" | "resume") => ipcRenderer.invoke("pi:task-hold", id, action),
  abort: () => ipcRenderer.invoke("pi:abort"),
  abortBusy: () => ipcRenderer.invoke("pi:abortBusy"),
  setThinkingLevel: (level: string) => ipcRenderer.invoke("pi:thinking", level),
  thinkingLevel: () => ipcRenderer.invoke("pi:thinking:get"),
  compact: (instructions?: string) => ipcRenderer.invoke("pi:compact", instructions),
  undo: () => ipcRenderer.invoke("pi:undo"),
  /** 最近一次压缩实际下发的指令（用于界面展示与门禁取证）。 */
  compactInstructions: () => ipcRenderer.invoke("pi:compact:instructions"),
  /** 最近一次压缩后重读的结果（fail-open 时的唯一观测口）。 */
  compactRecall: () => ipcRenderer.invoke("pi:compact:recall"),
  setTrust: (trust: "partial" | "full") => ipcRenderer.invoke("pi:trust", trust),
  /** 自治度策略热更（主进程准入路径上生效，不只是 UI 过滤）。 */
  setPolicy: (policy: unknown, opts?: { persist?: boolean }) => ipcRenderer.invoke("pi:policy", policy, opts),
  setWorkGraphMode: (enabled: boolean) => ipcRenderer.invoke("pi:workgraph:mode", enabled),
  /** 读回主进程的当前策略（唯一真相在那边，UI 不另存一份）。 */
  getPolicy: () => ipcRenderer.invoke("pi:policy:get"),

  forkPoints: () => ipcRenderer.invoke("pi:fork-points"),
  navigate: (entryId: string) => ipcRenderer.invoke("pi:navigate", entryId),

  /** 全量运行时快照（二级页面的唯一真实数据源）。 */
  snapshot: () => ipcRenderer.invoke("cerebro:snapshot"),
  /** 轨迹事件流（只读投影，回放/导出用）。 */
  trajectory: () => ipcRenderer.invoke("cerebro:trajectory"),
  /** 轨迹深度详情（thinking 原文 / 工具结果全文 / 逐请求 usage / 系统提示词，按需取）。 */
  trajectoryDeep: () => ipcRenderer.invoke("cerebro:trajectory:deep"),
  /** 导出轨迹为 Markdown（只写派生副本，不动原始证据）。 */
  exportTrajectory: () => ipcRenderer.invoke("cerebro:trajectory:export"),

  /** 历史消息（恢复的会话不回放事件，必须单独读）。 */
  history: (req?: { conversationId?: string; projectId?: string }) => ipcRenderer.invoke("cerebro:history", req),

  /** 可用技能（`/` 补全的数据源）。**已按智能体技能域过滤**。 */
  skills: () => ipcRenderer.invoke("cerebro:skills"),
  /** 技能域过滤的真实结果（总数 / 保留 / 被隐去的条目 / 是否 fail-open）。 */
  skillFilterInfo: () => ipcRenderer.invoke("cerebro:skills:filter-info"),
  /** 切换当前智能体的技能域（空数组 = 不过滤）。 */
  setSkillDomains: (domains: string[]) =>
    ipcRenderer.invoke("cerebro:skills:domains", domains),
  /** 技能使用统计与淘汰建议（只给建议，不删文件）。 */
  skillUsage: () => ipcRenderer.invoke("cerebro:skills:usage"),
  /** 跨会话检索日记原文。不摘要。 */
  searchHistory: (query: string) => ipcRenderer.invoke("cerebro:history:search", query),

  /** 长期记忆（租户级 MEMORY.md）。 */
  memory: () => ipcRenderer.invoke("cerebro:memory"),
  /** 本轮**实际**注入给模型的记忆正文（收集→去重→预算→渲染之后）。 */
  memoryInjection: () => ipcRenderer.invoke("cerebro:memory:injection"),
  /** 记忆分域迁移：默认只出计划（dryRun），确认后才落盘。 */
  memoryMigrate: (payload?: { dryRun?: boolean }) =>
    ipcRenderer.invoke("cerebro:memory:migrate", payload),
  memorySave: (payload: { content: string; enabled: boolean }) =>
    ipcRenderer.invoke("cerebro:memory:save", payload),
  /** 用户画像层（USER.md）保存。 */
  memorySaveProfile: (payload: { content: string }) =>
    ipcRenderer.invoke("cerebro:memory:save-profile", payload),
  /** 手动触发一次自动萃取（绕过节流）。turnText 只记本轮文字，不发主模型。 */
  memoryExtract: (payload?: { turnText?: string }): Promise<{ applied: number; skipped: number }> =>
    ipcRenderer.invoke("cerebro:memory:extract", payload),
  /** 自动萃取开关（落盘 + 即时生效）。 */
  memoryAuto: (payload: { enabled: boolean }) =>
    ipcRenderer.invoke("cerebro:memory:auto", payload),
  /** 技能沉淀审批（落盘 + 即时生效）。默认开。 */
  skillWriteApproval: (payload: { enabled: boolean }) =>
    ipcRenderer.invoke("cerebro:skill:approval", payload),
  /** 记忆注入预算（字节；0 或负数 = 不限）。 */
  setMemoryBudget: (bytes: number) =>
    ipcRenderer.invoke("cerebro:memory:budget", { bytes }),

  /**
   * 记忆清理：列出需要人工过目的条目（aging + stale）。
   *
   * 刻意没有对应的"批量删除"接口。过期 ≠ 错误，见 memory-curation.ts。
   */
  memoryCuration: () => ipcRenderer.invoke("cerebro:memory:curation"),

  /* ── 内嵌浏览器面板（ADR-0011）── */
  browserCapability: () => ipcRenderer.invoke("cerebro:browser:capability"),
  browserState: (threadId: string) => ipcRenderer.invoke("cerebro:browser:state", threadId),
  browserOpen: (payload: { threadId: string; url: string }) =>
    ipcRenderer.invoke("cerebro:browser:open", payload),
  browserClose: (payload: { threadId: string; tabId: string }) =>
    ipcRenderer.invoke("cerebro:browser:close", payload),
  browserNavigate: (payload: { threadId: string; tabId: string; url?: string; direction?: "back" | "forward" | "reload" }) =>
    ipcRenderer.invoke("cerebro:browser:navigate", payload),
  browserTakeover: (payload: { tabId: string; held: boolean }) =>
    ipcRenderer.invoke("cerebro:browser:takeover", payload),
  /** 面板区域变化时对位 WebContentsView；null = 面板收起。 */
  browserRect: (rect: { x: number; y: number; width: number; height: number } | null) =>
    ipcRenderer.invoke("cerebro:browser:rect", rect),
  browserSecretInput: (payload: { id: string; value: string | null }) =>
    ipcRenderer.invoke("cerebro:browser:secret-input", payload),

  /* ── 定时任务 ── */
  fileRead: (p: string, opts?: { userPick?: boolean }): Promise<{ ok: boolean; text?: string; lines?: number; path?: string; error?: string }> =>
    ipcRenderer.invoke("cerebro:file-read", p, opts),
  docPreview: (p: string, opts?: { userPick?: boolean; requestId?: string }) => ipcRenderer.invoke("cerebro:doc-preview", p, opts),
  /** 大文件转换的阶段进度。返回取消订阅函数，换文件时由渲染层解绑。 */
  onDocPreviewProgress: (fn: (p: DocPreviewProgressPayload) => void) => {
    const handler = (_e: unknown, p: DocPreviewProgressPayload) => fn(p);
    ipcRenderer.on("cerebro:doc-preview-progress", handler);
    return () => ipcRenderer.removeListener("cerebro:doc-preview-progress", handler);
  },
  readPreviewBytes: (p: string) => ipcRenderer.invoke("cerebro:preview-bytes", p),
  fileSave: (payload: { path: string; content: string; expectedText?: string }): Promise<{ ok: boolean; path?: string; bytes?: number; error?: string }> =>
    ipcRenderer.invoke("cerebro:file-save", payload),
  schedulesList: () => ipcRenderer.invoke("schedules:list"),
  schedulesAdd: (input: { name: string; prompt: string; tenantId: string; conversationId: string; trigger: { kind: "once"; at: string } | { kind: "daily"; hour: number; minute: number } | { kind: "interval"; minutes: number } }) =>
    ipcRenderer.invoke("schedules:add", input),
  schedulesRemove: (id: string) => ipcRenderer.invoke("schedules:remove", id),
  schedulesSetEnabled: (payload: { id: string; enabled: boolean }) =>
    ipcRenderer.invoke("schedules:set-enabled", payload),
  schedulesRunNow: (id: string) => ipcRenderer.invoke("schedules:run-now", id),
  schedulesHistory: (limit?: number) => ipcRenderer.invoke("schedules:history", limit),
  schedulesNextRun: (id: string) => ipcRenderer.invoke("schedules:next-run", id),
  /** 系统目录选择器（审计报告输出位置等）。取消返回空串。 */
  pickDirectory: () => ipcRenderer.invoke("cerebro:pick-dir"),
  /** 技能飞轮状态：库容/淘汰候选/归档清单（ADR-0013 P1）。 */
  skillFlywheel: () => ipcRenderer.invoke("cerebro:skill:flywheel", {}),
  skillArchive: (name: string) => ipcRenderer.invoke("cerebro:skill:archive", { name }),
  skillRevive: (dirPath: string) => ipcRenderer.invoke("cerebro:skill:revive", { dirPath }),
  /** 导出当前会话的可验证审计报告（ADR-0013；需在设置开启并选目录）。 */
  proofExport: (conversationId?: string) => ipcRenderer.invoke("cerebro:proof:export", conversationId),
  /** 专家巡检：扫本机未导入的专家。 */
  expertsScan: () => ipcRenderer.invoke("cerebro:experts:scan"),
  /** 导入一个巡检发现的专家（复制画像成 Cortex 预设，不动源目录）。 */
  expertsImport: (dir: string) => ipcRenderer.invoke("cerebro:experts:import", dir),

  /** 确认一条记忆仍然成立（只刷新人工确认时间，不改文本）。 */
  memoryConfirm: (payload: { text: string }) =>
    ipcRenderer.invoke("cerebro:memory:confirm", payload),

  /** 删除一条记忆（单条；服务端会先备份整份文件）。 */
  memoryDelete: (payload: { text: string }) =>
    ipcRenderer.invoke("cerebro:memory:delete", payload),

  /**
   * 上下文预算（压缩阈值 + 重读预算）。
   *
   * 让"多少 token 会压缩""压缩后能读回多少"变成可查的数字，
   * 而不是让用户去猜。
   */
  contextBudget: () => ipcRenderer.invoke("cerebro:context:budget"),

  /** 压缩净收益（单次 + 跨压缩趋势）。 */
  contextPayoff: () => ipcRenderer.invoke("cerebro:context:payoff"),

  /**
   * L1 轻量清理开关（默认关闭）。
   *
   * 关闭是有意的：实测无判据修剪每次都亏（省的不如打破缓存丢掉的多）。
   */
  setContextPrune: (payload: { enabled: boolean; keepRecent?: number; maxCharsPerResult?: number }) =>
    ipcRenderer.invoke("cerebro:context:prune", payload),

  /** L1 状态：上次清理了什么、为什么没清理。 */
  contextPruneInfo: () => ipcRenderer.invoke("cerebro:context:prune:info"),

  /** L1 的持久化设置（重启后仍在的那个值，与运行时状态分开）。 */
  contextPruneSettings: () => ipcRenderer.invoke("cerebro:context:prune:settings"),

  /** 设置 L2 阈值主动压缩的百分比（1..100，0 = 关闭）。 */
  setProactiveCompact: (payload: { pct: number }) =>
    ipcRenderer.invoke("cerebro:context:proactive", payload),

  /** L2 状态：当前阈值 + 最近一次判定的理由。 */
  proactiveCompactInfo: () => ipcRenderer.invoke("cerebro:context:proactive:info"),

  /** 注入"本轮开始前闲置了多久"（毫秒，null = 恢复真实计时）。 */
  setProactiveIdle: (payload: { ms: number | null }) =>
    ipcRenderer.invoke("cerebro:context:proactive:idle", payload),

  /** 日记（agent_end 自动落盘的轮次记录）。 */
  diary: () => ipcRenderer.invoke("cerebro:diary"),

  /** 删除会话（连目录一起删；当前活跃会话会被拒绝）。 */
  deleteConversation: (id: string) => ipcRenderer.invoke("cerebro:conversations:delete", id),
  /** 重命名只写显示名，不改目录。 */
  renameConversation: (id: string, title: string) => ipcRenderer.invoke("cerebro:conversations:rename", id, title),
  /** 把未归属会话搬进已有工作空间。 */
  moveConversation: (id: string, projectId: string) => ipcRenderer.invoke("cerebro:conversations:move", id, projectId),
  /** 用独立进程打开同一个会话目录。 */
  openConversationWindow: (id: string) => ipcRenderer.invoke("cerebro:conversations:open-window", id),

  /** 上下文用量分布（按消息来源分类）。 */
  contextBreakdown: () => ipcRenderer.invoke("cerebro:context-breakdown"),

  /** 工作区空间占用。 */
  workspaceStats: () => ipcRenderer.invoke("cerebro:workspace-stats"),
  workspaceClean: (key: string) => ipcRenderer.invoke("cerebro:workspace-clean", key),

  /** 新建技能（沉淀为可复用的 /技能）。 */
  skillCreate: (payload: { name: string; description: string }) =>
    ipcRenderer.invoke("cerebro:skill:create", payload),
  /** 确认或放弃当前技能草案。未确认不会写入。 */
  confirmSkillDraft: (confirmed: boolean) =>
    ipcRenderer.invoke("cerebro:skill:confirm-draft", confirmed),

  /** 执行用户敲的 shell 命令（`!` 前缀）。 */
  shell: (command: string, opts?: { noEscalate?: boolean }) =>
    ipcRenderer.invoke("cerebro:shell", command, opts),

  /** 目标模式验证命令（主进程在会话工作区内代跑，退出码作为验收判定）。 */
  goalCheck: (command: string) => ipcRenderer.invoke("cerebro:goal-check", command),
  /** 观察式续跑：追加"如果续跑会重发什么"的审计条目（绝不触发执行）。 */
  goalObserveAppend: (entry: {
    conversationId: string;
    objective: string;
    wouldRerun: Array<{ key: string; text: string; check: string | null; status: string }>;
    wouldRecheck: Array<{ key: string; text: string; check: string | null; status: string }>;
  }) => ipcRenderer.invoke("cerebro:goal-observe:append", entry),
  goalObserveList: (limit?: number) => ipcRenderer.invoke("cerebro:goal-observe:list", limit),

  /** 选文件（附件）。 */
  chooseFiles: () => ipcRenderer.invoke("cerebro:choose-files"),
  /**
   * 把拖进来 / 粘进来的 `File` 换成磁盘绝对路径。
   *
   * ## 为什么必须走 preload
   *
   * Electron 32 起**移除了** `File.path`（非标准扩展，有安全争议），官方
   * 替代方案只有 `webUtils.getPathForFile` —— 而 `webUtils` 只在 preload
   * 里可用，Renderer 拿不到。
   *
   * 之前 Renderer 直接读 `(file as any).path`，在 Electron 40 上恒为
   * `undefined`，于是拖进来的文件 `filter(Boolean)` 后是空数组：界面上
   * 虚线框闪一下，什么都没加 —— 静默失败，用户只能去点「附加文件」。
   *
   * 目录也能拿到（返回值是目录路径），所以拖文件夹同样成立。
   * 纯 JS 构造、没落过盘的 `File` 会返回空串，调用方据此过滤。
   */
  pathsForFiles: (files: File[]): string[] =>
    (Array.isArray(files) ? files : []).map((f) => {
      try {
        return webUtils.getPathForFile(f) ?? "";
      } catch {
        /* 不是 File、或不是磁盘文件：不抛给 Renderer，交回空串由上层过滤 */
        return "";
      }
    }),
  savePastedImage: (name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke("cerebro:save-pasted-image", name, bytes),

  /** 回传审批决定（allow / always / deny）。 */
  approve: (id: string, decision: "allow" | "always" | "deny", conversationId?: string) =>
    ipcRenderer.invoke("cerebro:approve", id, decision, conversationId),

  /** 当前待审批列表。 */
  pendingApprovals: (conversationId?: string) => ipcRenderer.invoke("cerebro:pending-approvals", conversationId),

  /** 收件箱（设计方案 P1）：全部会话待决审批的指针快照。 */
  inboxList: () => ipcRenderer.invoke("cerebro:inbox:list"),
  /** 收件箱「全部拒绝」：逐条转发 resolveApproval，主进程侧只做编排。 */
  inboxDenyAll: (convId: string) => ipcRenderer.invoke("cerebro:inbox:deny-all", convId),
  /** 订阅收件箱变更（登记/移除时主进程广播），返回取消函数。 */
  onInboxUpdated: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on("inbox:updated", listener);
    return () => ipcRenderer.removeListener("inbox:updated", listener);
  },

  /** 任务面板（设计方案 P2）：跨会话后台任务快照（含停放会话）。 */
  tasksSnapshot: () => ipcRenderer.invoke("cerebro:tasks:snapshot"),
  /** 停止一个后台任务：按会话路由，复用现有 cancelBackgroundTask。 */
  tasksCancel: (convId: string, id: string) => ipcRenderer.invoke("cerebro:tasks:cancel", convId, id),
  /** 订阅任务变更（bg-tasks-changed / 启停转发时主进程广播），返回取消函数。 */
  onTasksUpdated: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on("tasks:updated", listener);
    return () => ipcRenderer.removeListener("tasks:updated", listener);
  },

  /** 写冲突黄条（P3）：主进程在写类审批事件上检测共持仓库后广播。 */
  onApprovalHint: (cb: (hint: { convId: string; id: string; text: string }) => void) => {
    const listener = (_e: unknown, hint: { convId: string; id: string; text: string }) => cb(hint);
    ipcRenderer.on("approval:hint", listener);
    return () => ipcRenderer.removeListener("approval:hint", listener);
  },

  /** /worktree <分支>：派生隔离工作区（返回路径，新会话绑定由渲染层 start 完成）。 */
  worktreeCreate: (branch: string) =>
    ipcRenderer.invoke("cerebro:worktree:create", branch) as Promise<
      { ok: true; path: string; branch: string; repoRoot: string } | { ok: false; error: string }
    >,
  ...(IS_E2E ? {
    /** 测试环境才可用：弹出审批卡但不执行。带会话 id 时打到那条，不要求正在看。 */
    e2eHoldApproval: (command: string, conversationId?: string) => ipcRenderer.invoke("cerebro:e2e-hold-approval", command, conversationId),
    /** 测试环境才可用：先审批，允许后才写标记文件。带会话 id 时打到那条。 */
    e2eHoldExec: (command: string, conversationId?: string) => ipcRenderer.invoke("cerebro:e2e-hold-exec", command, conversationId),
    /** 测试环境才可用：走真实审批卡，等点击后再回判定与授权计数。 */
    e2eGateAwait: (req: { tool: string; args: unknown }) => ipcRenderer.invoke("cerebro:e2e-gate-await", req),
    /** 测试环境才可用：把当前 runtime 标成真在跑（验证 Script aborted 保护）。 */
    e2eHoldExecution: (on: boolean) => ipcRenderer.invoke("cerebro:e2e-hold-execution", on),
    /** 测试环境才可用：追加用户消息，不发给模型。给压缩门禁补估算体量。 */
    e2eAppendUser: (text: string) => ipcRenderer.invoke("cerebro:e2e-append-user", text),
    e2eHostCount: () => ipcRenderer.invoke("cerebro:e2e-host-count"),
    e2eCrashHost: () => ipcRenderer.invoke("cerebro:e2e-crash-host"),
    /** 测试环境才可用：把技能挂到当前专家，并通知专家页。 */
    e2eBindSkill: (name: string) => ipcRenderer.invoke("cerebro:e2e-bind-skill", name),
    e2eSeedSkillDraft: (input: {
      task: string;
      steps: string[];
      priorSuccesses: number;
      corrected: boolean;
    }) => ipcRenderer.invoke("cerebro:e2e-seed-skill-draft", input),
  } : {}),

  /* 后台任务：长命令不阻塞对话，左下角胶囊显示运行中数量。 */
  bgStart: (command: string) => ipcRenderer.invoke("cerebro:bg-start", command),
  bgList: (onlyRunning?: boolean) => ipcRenderer.invoke("cerebro:bg-list", onlyRunning),
  bgCancel: (id: string) => ipcRenderer.invoke("cerebro:bg-cancel", id),
  bgRetry: (id: string) => ipcRenderer.invoke("cerebro:bg-retry", id),
  bgLog: (id: string) => ipcRenderer.invoke("cerebro:bg-log", id),

  /* 多 Agent 协作（模式：agents）。 */
  multiAgent: (req: {
    goal: string;
    topology?: "supervisor" | "peer" | "pipeline" | null;
    workerCount?: number;
    budgetMs?: number;
  }) => ipcRenderer.invoke("cerebro:multi-agent", req),

  /* 检查点 / 回退（对齐 Claude Code 的 /rewind）。 */
  checkpoints: () => ipcRenderer.invoke("cerebro:checkpoints"),
  rewind: (req: { entryId: string; scope: "both" | "code" | "conversation"; codeId?: string }) =>
    ipcRenderer.invoke("cerebro:rewind", req),
  ...(IS_E2E ? {
    /** 门禁专用入口（非 CEREBRO_E2E 环境下主进程会直接拒绝）。 */
    e2eCheckpoint: (req: { prompt: string; writes: Array<{ tool: string; path: string; content?: string }> }) =>
      ipcRenderer.invoke("cerebro:e2e-checkpoint", req),
  } : {}),

  /** 规则级审批：重载规则文件（用户改完规则后热更）。 */
  reloadRules: () => ipcRenderer.invoke("cerebro:reload-rules"),
  /** 当前生效的规则条数与文件路径。 */
  rulesInfo: () => ipcRenderer.invoke("cerebro:rules-info"),
  /** 用户 hooks：重载配置（改完不必重启）。 */
  reloadHooks: () => ipcRenderer.invoke("cerebro:reload-hooks"),
  /** 用户 hooks 当前状态（含配置错误）。 */
  hooksInfo: () => ipcRenderer.invoke("cerebro:hooks-info"),
  pluginsList: () => ipcRenderer.invoke("cerebro:plugins:list"),
  panelsList: () => ipcRenderer.invoke("cerebro:panels:list"),
  panelsApprove: (pluginId: string, panelId: string) => ipcRenderer.invoke("cerebro:panels:approve", pluginId, panelId),
  panelsRevoke: (pluginId: string, panelId: string) => ipcRenderer.invoke("cerebro:panels:revoke", pluginId, panelId),
  /** 面板数据通道：渲染层透传信封，kind 裁决在主进程（panel-data.ts 白名单）。 */
  panelData: (req: { pluginId: string; panelId: string; requestId: string; kind: string }) =>
    ipcRenderer.invoke("cerebro:panel:data", req),
  /** 面板事件订阅：主进程只广播事件名（零载荷），返回退订函数。 */
  onPanelEvent: (cb: (e: { name: string }) => void) => {
    const listener = (_e: unknown, payload: { name: string }) => cb(payload);
    ipcRenderer.on("panel:event", listener as never);
    return () => ipcRenderer.removeListener("panel:event", listener as never);
  },
  setPluginHooks: (id: string, enabled: boolean) => ipcRenderer.invoke("cerebro:plugins:set-hooks", id, enabled),
  ...(IS_E2E ? {
    /** 门禁专用：用真实判定链路问一次"会不会被拦"。 */
    e2eGate: (req: { tool: string; args: unknown }) => ipcRenderer.invoke("cerebro:e2e-gate", req),
    /** 门禁专用：跑 task 工具的参数校验与形态判定（不真的派子代理）。 */
    e2eTaskShape: (req: { goal: string }) => ipcRenderer.invoke("cerebro:e2e-task-shape", req),
  } : {}),

  /** MCP 服务器清单。 */
  mcpServers: () => ipcRenderer.invoke("cerebro:mcp"),

  /** 增/删 MCP 服务器（cfg 传 null 表示删除）。 */
  saveMcpServer: (name: string, cfg: unknown | null) => ipcRenderer.invoke("cerebro:mcp:save", name, cfg),

  /** mcp.json 绝对路径。 */
  mcpConfigPath: () => ipcRenderer.invoke("cerebro:mcp:path"),

  /* ── 安装：审查 → 探活 → 写配置（真实执行） ── */
  /** 安装前静态审查（不执行任何东西）。 */
  auditInstall: (req: { kind: "npm-package" | "local-script" | "skill"; name: string; scriptPath?: string; packageSpec?: string }) =>
    ipcRenderer.invoke("cerebro:install:audit", req),
  /** 安装 MCP 服务器（npx 预热 + 真实握手 + 写 mcp.json）。 */
  installMcp: (req: {
    name: string; source: "npx" | "script"; packageSpec?: string; scriptPath?: string;
    args?: string[]; description?: string; requiredEnv?: string[];
    confirmed?: boolean; trust?: "partial" | "full";
  }) => ipcRenderer.invoke("cerebro:mcp:install", req),
  /** 卸载 MCP 服务器（配置 + 凭据）。 */
  uninstallMcp: (name: string) => ipcRenderer.invoke("cerebro:mcp:uninstall", name),
  /** 只探活不安装。 */
  probeMcp: (req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[];
  }) => ipcRenderer.invoke("cerebro:mcp:probe", req),
  /** 权限预演：真的跑一遍并记录它碰了什么（不落盘、不装）。 */
  dryRunMcp: (req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[]; timeoutMs?: number;
  }) => ipcRenderer.invoke("cerebro:mcp:dryrun", req),
  /** 凭据摘要（不含明文）。 */
  toolSecrets: (owner?: string) => ipcRenderer.invoke("cerebro:secrets", owner),
  /** 写/删一个工具凭据。 */
  setToolSecret: (p: { owner: string; key: string; value: string }) =>
    ipcRenderer.invoke("cerebro:secrets:set", p),
  /** 凭据库是否接了系统钥匙串。 */
  credentialStoreSecure: () => ipcRenderer.invoke("cerebro:secrets:secure"),
  /** 安装技能（generated / directory / git）。 */
  installSkill: (req: {
    source: "generated" | "directory" | "git"; name: string;
    markdown?: string; directory?: string; repoUrl?: string; relPath?: string;
    confirmed?: boolean; trust?: "partial" | "full";
  }) => ipcRenderer.invoke("cerebro:skill:install", req),
  /** 扫描技能仓库（不安装，只列出与审查）。 */
  scanSkillRepo: (repoUrl: string) => ipcRenderer.invoke("cerebro:skill:scan", repoUrl),
  /** 卸载技能。 */
  uninstallSkill: (name: string, file?: string) => ipcRenderer.invoke("cerebro:skill:uninstall", name, file),
  previewShot: (url: string) => ipcRenderer.invoke("cerebro:preview:shot", url),

  /** 可用模型 + 凭据状态。 */
  models: () => ipcRenderer.invoke("pi:models"),

  /** 磁盘上真实存在的会话目录。 */
  conversations: () => ipcRenderer.invoke("cerebro:conversations"),

  /* ── 项目（Project）：会话的分组容器 ── */

  /** 项目清单（含每个项目的会话数）。 */
  projects: () => ipcRenderer.invoke("cerebro:projects"),
  /** 建项目（真建目录 `_projects/{id}/_conversations`）。 */
  createProject: (input: { name?: string; id?: string; linkedDirs?: string[] }) =>
    ipcRenderer.invoke("cerebro:projects:create", input),
  updateProject: (id: string, patch: { name?: string; linkedDirs?: string[] }) =>
    ipcRenderer.invoke("cerebro:projects:update", id, patch),
  /** 删项目：只删记录不删目录（目录里是用户真实产物）。 */
  deleteProject: (id: string) => ipcRenderer.invoke("cerebro:projects:delete", id),
  /** 在项目下新建会话（只建目录，切换走 start）。 */
  newProjectConversation: (projectId: string) =>
    ipcRenderer.invoke("cerebro:projects:new-conversation", projectId),
  projectMemory: (projectId: string) =>
    ipcRenderer.invoke("cerebro:projects:memory", projectId),
  saveProjectMemory: (projectId: string, text: string) =>
    ipcRenderer.invoke("cerebro:projects:memory:save", projectId, text),

  /** 设置工具集，返回 SDK 的真实 active 名单。 */
  setTools: (names: string[]) => ipcRenderer.invoke("pi:tools:set", names),

  /** 应用智能体预设（工具集 + 信任 + 画像）。 */
  applyPreset: (preset: unknown) => ipcRenderer.invoke("pi:preset:apply", preset),

  setPersona: (persona: string) => ipcRenderer.invoke("pi:persona", persona),
  setSessionName: (name: string) => ipcRenderer.invoke("pi:session-name", name),

  /** 读会话内文件（主进程走真实路径守卫）。 */
  readFile: (relPath: string) => ipcRenderer.invoke("cerebro:read-file", relPath),

  /** 路径守卫自检（真的跑一遍 decidePath）。 */
  guardProbe: () => ipcRenderer.invoke("cerebro:guard-probe"),

  /** 本地证据链（JSONL）。 */
  trace: (limit?: number) => ipcRenderer.invoke("cerebro:trace", limit),

  exportSession: () => ipcRenderer.invoke("cerebro:export-session"),

  filetree: (root?: string) => ipcRenderer.invoke("cerebro:filetree", root),

  /** 订阅运行时事件，返回取消函数。 */
  onEvent: (cb: (e: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on("pi:event", listener);
    return () => ipcRenderer.removeListener("pi:event", listener);
  },
});
