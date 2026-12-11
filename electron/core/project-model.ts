/**
 * 项目模型（Project）—— 把平铺的会话列表变成「项目 → 会话」的树。
 *
 * ## 为什么需要这一层
 *
 * 之前 Cortex 只有一个全局「最近会话」列表：租户下所有 `_conversations/*`
 * 平铺展示，侧栏截断到 30 条。真实使用中这很快失效：
 *
 *   · 一个租户下会累积几十上百个会话（`task-1792627267313` 这种 id
 *     本身也不传达任何信息）；
 *   · 同一件事的多个会话（修 bug → 补测试 → 重构）在列表里被打散，
 *     而且**彼此不知道对方存在** —— 各自从零开始，重复交代同样的背景；
 *   · 想续上次的活，只能靠"我记得大概是几天前那个"。
 *
 * 项目把这三件事一起解决：分组、归属、以及一份跨会话共享的项目记忆。
 *
 * ## 关键约束：项目根必须落在工作卷内
 *
 * `workspace.ts` 的 `sessionWorkspace()` 对 `projectRoot` 做三步：
 *
 *     const resolved = path.resolve(CEREBRO_WORKSPACE, ctx.projectRoot);
 *     if (isUnder(resolved, CEREBRO_WORKSPACE))
 *       return `{resolved}/_conversations/{conversationId}`;
 *
 * 也就是**只有落在工作卷内的项目根才生效，否则静默回落到会话目录**。
 * 这个约束不能为了"直接绑用户的 ~/Desktop/my-app"而拆掉：
 * 拆了等于给文件工具一条绕过会话隔离的捷径，而 path-guard 的
 * 整个前提就是"会话目录是一个封闭的边界"。
 *
 * 所以项目的形状是：
 *
 *     {ws}/{tenant}/_projects/{projectId}/                 ← 项目归属目录
 *         MEMORY.md                                       ← 项目级共享记忆
 *         _conversations/{conversationId}/                ← 单个对话的 cwd
 *
 * 外部代码目录通过 `linkedDirs` **只作为只读参考**（在提示里告知路径，
 * 需要读时走"会话外路径审批"），不作为项目根。这样两件事都成立：
 * 项目内的活有稳定的落点，外部真实代码仍受审批约束。
 *
 * ## 为什么 id 与 name 分开
 *
 * id 会进磁盘路径，必须窄字符集（`[A-Za-z0-9_-]`）；name 是给人看的，
 * 允许中文与空格。用 name 当目录名会在 Windows 上炸（大小写不敏感 +
 * 非法字符），也会让"改名"变成"搬家"。
 */

/** 项目根目录名（与 `_conversations` 同级，同一套命名风格）。 */
export const PROJECTS_DIRNAME = "_projects";

/**
 * 项目 id 的合法字符。
 *
 * 比会话 id 更窄（不含点）：项目目录可能被当成 cwd 传给 shell，
 * 含点会让 `..` 类路径有机会构造出来。会话 id 那边允许点是因为
 * Python 侧 `_safe_conversation_component` 已定为 `[A-Za-z0-9_-]`
 * —— 这里保持一致更好，两点都统一成同一套。
 */
const ID_ALLOWED = /[^A-Za-z0-9_-]/g;
const MAX_ID = 64;
const MAX_NAME = 80;

export interface Project {
  /** 稳定 id，进磁盘路径。 */
  id: string;
  /** 显示名（可中文，可改，不影响目录）。 */
  name: string;
  /**
   * 项目根（**相对工作卷**，如 `{tenant}/_projects/{id}`）。
   *
   * 存相对而非绝对：工作卷根可能因 `CEREBRO_WORKSPACE_HOST` 或
   * 新旧目录切换（CortexWorkspace / CerebroWorkspace）而变化，
   * 存绝对路径会让老项目在换卷后指向不存在的目录。
   */
  root: string;
  /**
   * 关联的外部代码目录（绝对路径，只读参考）。
   *
   * 不进 `projectRoot`（那会绕开会话隔离），只在提示里声明"这个项目
   * 对应的真实代码在哪"，模型需要时走会话外审批去读。
   */
  linkedDirs: string[];
  createdAt: string;
  /** 最近一次活动时间（用于侧栏排序）。 */
  updatedAt: string;
}

export interface ProjectStore {
  version: 1;
  projects: Project[];
}

export const EMPTY_STORE: ProjectStore = { version: 1, projects: [] };

/**
 * 把任意字符串规范成合法 id。
 *
 * 返回空串表示"无法规范化"（比如全是非法字符），调用方必须拒绝
 * 而不是自己拼一个兜底 —— 静默改 id 会让用户找不到自己的项目。
 */
export function normalizeProjectId(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const cleaned = s.replace(ID_ALLOWED, "-").replace(/^[-_]+|[-_]+$/g, "");
  return cleaned.slice(0, MAX_ID);
}

/** 项目名清洗：去控制字符、折叠空白、限长。空则回落到 id。 */
export function normalizeProjectName(raw: string, fallbackId: string): string {
  const s = String(raw ?? "")
    /* 控制字符一律去掉：它们会让侧栏渲染出豆腐块或不可见字符 */
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (s || fallbackId).slice(0, MAX_NAME);
}

/**
 * 清洗一个项目对象（读盘/收 IPC 都过这里）。
 *
 * 返回 null 表示这条**不可用**：缺 id / id 规范化后为空 / root 缺失。
 * 之所以丢整条而不是修补：一个 root 坏了的项目点进去会落到会话目录，
 * 用户以为进了项目、实际在别处写文件 —— 那比"这个项目加载失败"糟得多。
 */
export function sanitizeProject(raw: unknown): Project | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;

  const id = normalizeProjectId(String(o.id ?? ""));
  if (!id) return null;

  const rootRaw = String(o.root ?? "").trim();
  if (!rootRaw) return null;
  /**
   * root 只接受**相对路径**。绝对路径进来一律拒：它要么绕开工作卷
   * 约束（安全），要么在换卷后失效（可用性）。两种都不该静默通过。
   */
  if (rootRaw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rootRaw)) return null;
  if (rootRaw.split(/[\\/]/).includes("..")) return null;

  const linked = Array.isArray(o.linkedDirs)
    ? o.linkedDirs
        .filter((d): d is string => typeof d === "string")
        .map((d) => d.trim())
        .filter((d) => d.startsWith("/") || /^[A-Za-z]:[\\/]/.test(d))
        /* 去重：同一目录写两遍没有意义，只会让提示重复占 token */
        .filter((d, i, arr) => arr.indexOf(d) === i)
        .slice(0, 8)
    : [];

  const created = typeof o.createdAt === "string" && o.createdAt ? o.createdAt : new Date().toISOString();
  const updated = typeof o.updatedAt === "string" && o.updatedAt ? o.updatedAt : created;

  return {
    id,
    name: normalizeProjectName(String(o.name ?? ""), id),
    root: rootRaw.replace(/\\/g, "/").replace(/\/+$/, ""),
    linkedDirs: linked,
    createdAt: created,
    updatedAt: updated,
  };
}

/** 清洗整个存储（坏条目丢弃，不因为一条坏掉全盘不可用）。 */
export function sanitizeStore(raw: unknown): ProjectStore {
  if (!raw || typeof raw !== "object") return { ...EMPTY_STORE, projects: [] };
  const list = Array.isArray((raw as { projects?: unknown }).projects)
    ? ((raw as { projects: unknown[] }).projects)
    : [];
  const out: Project[] = [];
  const seen = new Set<string>();
  for (const p of list) {
    const clean = sanitizeProject(p);
    /* id 重复会让"两个项目指向同一目录"，保留先出现的 */
    if (clean && !seen.has(clean.id)) {
      seen.add(clean.id);
      out.push(clean);
    }
  }
  return { version: 1, projects: out };
}

/**
 * 项目根（相对工作卷）。**这是写入 projects 的 root 字段的唯一来源** —
 * 别处在拼路径时必须调它，否则规则会漂移。
 */
export function projectRootOf(tenantId: string, projectId: string): string {
  const t = String(tenantId ?? "").trim();
  const id = normalizeProjectId(projectId);
  if (!t || !id) return "";
  return `${t}/${PROJECTS_DIRNAME}/${id}`;
}

/** 项目记忆文件（相对工作卷）：`{tenant}/_projects/{id}/MEMORY.md`。 */
export function projectMemoryRelPath(tenantId: string, projectId: string): string {
  const root = projectRootOf(tenantId, projectId);
  return root ? `${root}/MEMORY.md` : "";
}

/**
 * 由会话目录路径反推它属于哪个项目。
 *
 * ## 为什么用路径判断而不是查表
 *
 * 会话目录的真实位置就在磁盘上：`{ws}/{tenant}/_projects/{id}/_conversations/{conv}`
 * 或 `{ws}/{tenant}/_conversations/{conv}`。以路径为准的好处是
 * **不需要额外的一致性维护** —— 用户在 Finder 里把会话目录挪进项目，
 * 下次列表就自动归到那个项目下；反之亦然。若改成"建会话时记一条归属"
 * 的软链接表，磁盘动一次就永久对不上了。
 *
 * 因此项目化的会话目录结构定为：
 *
 *     {ws}/{tenant}/_projects/{id}/_conversations/{conv}
 *
 * 与租户级完全同构，只是多一层 `_projects/{id}`。
 */
export function projectIdOfPath(tenantId: string, convPath: string): string | null {
  if (!convPath) return null;
  const norm = String(convPath).replace(/\\/g, "/").replace(/\/+$/, "");
  /**
   * 定位 `/_projects/`，其后第一段就是项目 id。
   *
   * 不把租户名编进 marker：调用方拿到的 tenantId 经常是空的
   * （settings.tenantId 默认空串，真实租户在主进程 identity 里），
   * 编进去会让所有项目内会话被判成"未归属"。
   * `_projects/{id}/_conversations/` 这段结构自己就足够定位。
   * 租户参数保留以维持签名稳定，不再参与判断。
   */
  const marker = `/${PROJECTS_DIRNAME}/`;
  const at = norm.lastIndexOf(marker);
  if (at < 0) return null;
  void tenantId;
  const rest = norm.slice(at + marker.length).split("/")[0];
  /**
   * `_conversations` 是目录名不是项目 id。
   *
   * `{tenant}/_projects/_conversations/x` 这种路径没有真实项目与之对应，
   * 但按"取 marker 后第一段"会把 `_conversations` 当成项目 id。
   * 渲染层（src/project-group.ts）有同一条排除规则 —— 两边必须一致，
   * 否则侧栏会把一个不存在的项目显示成有会话。
   */
  if (rest === "_conversations") return null;
  return rest && normalizeProjectId(rest) === rest ? rest : null;
}

export interface GroupedConversations<T> {
  /** 项目 id → 该项目下的会话（保持输入顺序）。 */
  byProject: Map<string, T[]>;
  /** 不属于任何项目的会话。 */
  loose: T[];
}

/**
 * 按项目给会话分组。
 *
 * 保持输入顺序：调用方已经按"固定置顶 + 更新时间倒序"排过了，
 * 这里再排一次会把用户的固定操作冲掉。
 */
export function groupConversationsByProject<T>(
  tenantId: string,
  convs: T[],
  pathOf: (c: T) => string,
): GroupedConversations<T> {
  const byProject = new Map<string, T[]>();
  const loose: T[] = [];
  for (const c of convs) {
    const pid = projectIdOfPath(tenantId, pathOf(c));
    if (!pid) {
      loose.push(c);
      continue;
    }
    const arr = byProject.get(pid);
    if (arr) arr.push(c);
    else byProject.set(pid, [c]);
  }
  return { byProject, loose };
}

/**
 * 项目在侧栏的排序键：最近活动优先，其次名称。
 *
 * 不用创建时间：一个三个月前建、昨天还在用的项目应该排在前面 ——
 * 用户找的是"我最近在干的活"，不是"我最近建的空壳"。
 */
export function orderProjects(projects: Project[]): Project[] {
  return projects.slice().sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return a.name.localeCompare(b.name);
  });
}

/**
 * 生成一个新项目 id。
 *
 * 带随机后缀而不是纯递增：多个窗口/多台设备同时建项目时纯递增会撞，
 * 而撞了之后 sanitizeStore 会静默丢掉后一个（用户看到"建了但没出现"）。
 */
export function newProjectId(now: number = Date.now(), rand: () => number = Math.random): string {
  const suffix = Math.floor(rand() * 36 ** 4).toString(36).padStart(4, "0");
  return `p${now.toString(36)}-${suffix}`;
}

/**
 * 在项目里新建会话时用的会话 id。
 *
 * 与租户级 `task-<ts>` 同风格，但加项目前缀以便从 id 本身就能看出归属
 * （日志/trace 里看到 `p1a2b3c4-...` 就知道是哪个项目的）。
 */
export function newConversationIdInProject(
  projectId: string,
  now: number = Date.now(),
): string {
  const pid = normalizeProjectId(projectId);
  return pid ? `${pid}-task-${now}` : `task-${now}`;
}

/**
 * 当前项目的身份信息（纯数据，主进程与门禁共用）。
 *
 * 2026-12-10 的真实事故：侧栏归属是 AI蜜罐，但模型把「这个项目」理解成
 * AI BAS Platform，因为**项目名和 linkedDirs 从来没进过系统提示**，而全局
 * coding 记忆里全是 BAS 事实。项目身份必须是一份可复用的显式数据：
 * 既注入 system prompt，也写进项目 MEMORY.md，还供 memory_search 标来源。
 */
export interface ProjectIdentity {
  id: string;
  name: string;
  /** 工作卷内的项目根（绝对路径）。不是用户代码目录。 */
  root: string;
  /** 用户代码目录，只读参考，读取前走会话外路径审批。 */
  linkedDirs: string[];
}

export function projectIdentityOf(project: Project, workspaceRoot: string): ProjectIdentity | null {
  if (!project?.id || !project.root) return null;
  const base = String(workspaceRoot ?? "").replace(/\/+$/, "");
  if (!base) return null;
  return {
    id: project.id,
    name: project.name || project.id,
    root: `${base}/${project.root.replace(/^\/+/, "")}`,
    linkedDirs: [...(project.linkedDirs ?? [])],
  };
}

/** 系统提示里的项目身份块。指代规则是防串项目的核心，不能省。 */
export function projectIdentityPrompt(id: ProjectIdentity): string {
  const linked = id.linkedDirs.length
    ? id.linkedDirs.map((d) => `- 关联目录（只读参考；读取前走会话外路径审批）：${d}`).join("\n")
    : "- 关联目录：无";
  /* 项目名来自用户输入，进 XML 属性必须先转义，避免引号破坏提示结构 */
  const safeName = String(id.name).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [
    `<cerebro-project name="${safeName}" id="${id.id}">`,
    `当前项目：${id.name}（id: ${id.id}）`,
    `- 项目根目录（工作卷内）：${id.root}`,
    linked,
    "指代规则：用户说「这个项目 / 当前项目 / 这里」时，优先指上面这个项目及其关联目录；关联目录为空或需要去关联目录之外时，先向用户确认，不要用全局记忆猜成别的项目。",
    "来源规则：长期记忆与历史日记是跨会话历史背景，标注为「全局 / 其他项目」的条目不代表当前项目，不能直接当作当前项目的代码路径或结论。",
    "</cerebro-project>",
  ].join("\n");
}

/**
 * 无项目会话（自由任务）的身份说明块。
 *
 * ## 为什么必须有（2026-12-11 事故回归）
 *
 * 用户在「新建任务」（不属于任何项目）里说"对 10.2.38.124 发起渗透测试"，
 * 模型开局第一条命令就 `ls /Users/qz/Desktop/AI蜜罐`，随后钻进
 * AI BAS Platform 的文档与任务 API —— 因为全局 coding 记忆里有目标情报
 * 和"当前项目根目录"锚点，而这个会话**没有项目身份块**，模型没有任何
 * 提示告诉它"你不属于任何项目，记忆里的项目不是你的任务书"。
 *
 * 有项目的会话靠 `projectIdentityPrompt` 锚定；无项目的会话此前是空档。
 * 本块补上这个空档：它不禁止用记忆（记忆仍然可见），只禁止把记忆里
 * 的其他项目**当作本任务的默认执行面**。
 */
export function noProjectPrompt(): string {
  return [
    "<cerebro-project-state none>",
    "本会话不属于任何项目（自由任务模式）。",
    "- 长期记忆里提到的项目目录、部署地址、目标情报等多是**其他项目的专属事实**，只作历史背景，不代表本任务的执行环境。",
    "- 不要把记忆里出现的其他项目（目录/文档/平台 API）当作本任务的默认执行面；任务应在当前会话环境内直接执行。",
    "- 确需借用其他项目的目录、文档或平台时，先向用户说明并征得同意再动手。",
    "</cerebro-project-state>",
  ].join("\n");
}

/**
 * 检测一条全局记忆事实里是否带"项目锚点"。
 *
 * ## 为什么靠正则而不是靠来源文件
 *
 * 理想状态是项目专属事实只存在于项目 MEMORY.md（2026-12-11 数据迁移
 * 已把 AI蜜罐 的 9 条迁走）。但记忆萃取是模型行为，无法保证以后不再把
 * 项目事实写进全局域 —— 所以渲染层需要一道兜底：内容里锚定了具体项目
 * 的条目，不管它躺在哪个域文件里，都不能以「xx 域」的中立口吻注入。
 *
 * 锚点特征（按真实事故条目归纳）：
 *   - "当前项目根目录 / 本项目根目录"：直接声明项目归属；
 *   - "勿与 X 混淆"：作者自己都意识到会串项目；
 *   - "（xx项目）"：括号内显式标注项目名。
 */
export function hasProjectAnchor(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  if (/(当前项目|本项目)的?根目录/.test(t)) return true;
  if (/勿与.{1,24}混淆/.test(t)) return true;
  if (/（[^（）]{1,16}项目）/.test(t)) return true;
  return false;
}

/** 新建 / 迁移项目 MEMORY.md 的骨架。只补身份，不碰用户已有内容。 */
export function projectMemoryTemplate(id: ProjectIdentity): string {
  const linked = id.linkedDirs.length
    ? id.linkedDirs.map((d) => `- 关联目录（只读参考，读取前走会话外路径审批）：${d}`).join("\n")
    : "- 关联目录：无（可在项目设置里补充）";
  return [
    `# 项目记忆 · ${id.name}`,
    "",
    "- 当前项目：" + id.name + `（id: ${id.id}）`,
    `- 项目根目录（工作卷内）：${id.root}`,
    linked,
    "- 用户说「这个项目 / 当前项目」时，优先指本项目及其关联目录；全局记忆里的其他项目只作历史背景。",
    "",
    "<!-- 以上由 Cortex 自动生成，用于项目身份锚定；下面写本项目专属事实。 -->",
    "",
  ].join("\n");
}
