import { app, BrowserWindow, ipcMain, dialog, shell, screen, session, utilityProcess, WebContentsView, safeStorage, type UtilityProcess } from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { loadLoginShellEnv } from "./core/shell-env.js";
import { CEREBRO_WORKSPACE } from "./core/workspace.js";
import { applyContextReferences } from "./core/context-reference.js";
import { captureWorkspaceChanges } from "./core/workspace-changes.js";
import { canPagePreview, renderPagePreview, type DocPreviewProgress, type DocPreviewProgressFn } from "./core/doc-preview.js";
import { sanitizeStore } from "./core/project-model.js";

/**
 * 本文件编译成 ESM（package.json 是 type: module），而 **ESM 没有 `__dirname`**。
 *
 * 直接用 `__dirname` 会在建窗口时抛
 *   ReferenceError: __dirname is not defined
 * 这个错误发生在 whenReady 回调里，被 Electron 吞掉 —— 表现为
 * **窗口永远不出现、控制台没有任何有用信息**（我在这上面耗了很久）。
 *
 * 所以从 import.meta.url 派生。注意 `import.meta` 只在 ESM 下有效，
 * 这也是主进程必须是 ESM 的直接后果。
 */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * 内嵌浏览器在另一个模块里建 WebContentsView。
 * 那个模块不能 require("electron")：会话宿主里 require 拿到的是 npm 包。
 * 主进程启动时把真正的构造器放到 global，浏览器模块只从这里取。
 */
Object.assign(globalThis, { app, BrowserWindow, session, WebContentsView });

/**
 * 可选的 userData 覆盖（供 e2e / 多开隔离用）。
 *
 * ⚠️ 必须在任何 `app.getPath("userData")` 调用之前设置：
 * Electron 会缓存这个路径，晚设置的无效。这里在模块顶层执行，
 * 早于 whenReady，所以是安全的。
 *
 * 为什么需要它：e2e 会真实写入设置（trust / conversationId / agents）。
 * 不隔离的话跑一次测试就把用户的真实配置改了 —— 实测发生过：
 * 测试把 conversationId 写成 "resume-test-A"，用户下次打开直接进测试会话。
 */
if (process.env.CEREBRO_USER_DATA) {
  app.setPath("userData", process.env.CEREBRO_USER_DATA);
}

/**
 * 项目改名 Cerebro → Cortex 的**设置迁移**（只做一次，幂等）。
 *
 * 背景：开发态下 Electron 的 userData 目录由 package.json 的 `name` 决定
 * （旧值 `cerebro-desktop`，新值 `cortex`）。改名后新目录是空的，
 * 用户此前的会话列表、信任级别、记忆开关全部"消失" —— 看起来就像数据丢了，
 * 但磁盘上的旧目录还在。这里在启动早期把旧目录**复制**到新目录。
 *
 * 为什么是复制不是重命名：重命名会让用户回滚旧版本时同样丢数据。
 * 复制留一份旧目录，代价只是几十 MB 磁盘，换来双向可回滚。
 *
 * 只复制用户数据文件，不复制 Chromium 缓存（Cache/GPUCache/Dawn* 等）——
 * 那些是几百 MB 的构建产物，跨版本复制没有意义，反而拖慢启动。
 */
function migrateLegacyUserData(): void {
  /**
   * 显式指定过 userData 的一律不动（e2e / 多开隔离场景）。
   *
   * 唯一的例外是 `CEREBRO_USER_DATA_FORCE_MIGRATE=1`：迁移链路本身
   * 无法在真实目录上验证（会改用户的 cerebro-settings.json），只能
   * 让测试把 userData 指到临时根、再要求这里照样跑一遍迁移。
   * 该开关只对隔离目录有意义，生产环境没人会设它。
   */
  if (process.env.CEREBRO_USER_DATA && process.env.CEREBRO_USER_DATA_FORCE_MIGRATE !== "1") return;

  const target = app.getPath("userData");
  const legacy = path.join(path.dirname(target), "cerebro-desktop");
  if (path.resolve(legacy) === path.resolve(target)) return;
  if (!fs.existsSync(legacy)) return;

  /**
   * ⚠️ 判据必须是 `cerebro-settings.json`，不是 `settings.json`。
   *
   * 踩过两次坑：
   *   1. 先写成「新目录非空就跳过」→ 迁移永远不执行。因为 Electron 在
   *      whenReady 之前就把 Cache/GPUCache/Local Storage 写进去了。
   *   2. 再写成「看 settings.json 存不存在」→ 判据根本不成立。
   *      本项目真正的配置载体是 `cerebro-settings.json`
   *      （见 settings-store.ts 的 `const FILE`），`settings.json` 只是
   *      早期遗留/无关文件，可能是个空 `{}`。
   *
   * 判据用错文件的后果是静默的：迁移"看起来跑了"，但用户的会话列表、
   * 信任级别、智能体配置全是默认值，界面表现就是"升级后记录全没了"。
   */
  const CONFIG_FILE = "cerebro-settings.json";
  if (fs.existsSync(path.join(target, CONFIG_FILE))) return;

  /** 旧目录里连配置文件都没有 → 没有可迁移的用户数据 */
  if (!fs.existsSync(path.join(legacy, CONFIG_FILE))) return;

  /** 明确跳过 Chromium 的缓存目录：体积大、跨版本无意义。 */
  const SKIP = new Set([
    "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
    "ShaderCache", "GrShaderCache", "CachedData", "CachedExtensionVSIXs",
    "Dictionaries", "Crashpad", "logs",
  ]);
  try {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(legacy)) {
      if (SKIP.has(entry)) continue;
      try {
        fs.cpSync(path.join(legacy, entry), path.join(target, entry), { recursive: true });
      } catch {
        /* 单个条目失败不该阻断启动：设置文件能迁过去就够了 */
      }
    }
    console.log(`[migrate] 已从 ${legacy} 迁移用户数据到 ${target}`);
  } catch (err) {
    /* 迁移是尽力而为：失败就走全新配置，不能因此起不来 */
    console.warn("[migrate] 迁移旧用户数据失败，将使用全新配置：", err);
  }
}
import {
  PiRuntime,
  readConversationHistory,
  type RuntimeEvent,
  type TrustLevel,
  type RuntimeSnapshot,
  type HistoryMessage,
  type ModelSnapshot,
  type ConversationSnapshot,
  type GuardProbeResult,
  type TraceRecord,
} from "./pi-runtime.js";
import { bindBrowserShown, browserCapabilityProbe, initSharedBrowserHost, sharedBrowser, shutdownExternalBrowser } from "./pi-runtime.js";
import { spawnSessionHost } from "./session-spawn.js";
import { type RuntimeLike, type RuntimeHost, setGovernanceEventSink, setProxyConflictQueryHandler } from "./runtime-proxy.js";
import { ApprovalInboxRegistry } from "./approval-inbox.js";
import { buildTaskSnapshot } from "./task-hub.js";
import type { BackgroundTask } from "./core/agents/background-tasks.js";
import { WorkspaceRegistry, type WriteConflict } from "./workspace-registry.js";
import { createWorktree } from "./core/worktree.js";

/**
 * 主进程侧持有的 runtime 形态（ADR-0017）：真实例活在宿主进程里，
 * 这里是代理。旧式直调（prompt/abort/dispose…）由 RuntimeHost 的
 * 动态转发承载：proxy.prompt(x) ≡ proxy.call("prompt", x)。
 * 原生 PiRuntime 类型只保留给类型导入（RuntimeEvent 等纯类型）。
 */
type RuntimeHostAlias = RuntimeHost;
import { ScheduleStore, type ScheduleEntry } from "./core/schedule-store.js";
import { scanLocalExperts, expertPersonaMaterial } from "./plugins/enterprise/expert-scanner.js";
import { attachSkillToExpert } from "./core/expert-growth.js";
import { compileProofReport } from "./plugins/enterprise/proof-export.js";
import { flywheelState, listArchived, archiveSkillDir, reviveSkill } from "./core/skill-flywheel.js";
import { redactText } from "./plugins/enterprise/redact-proxy.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings, type AgentPreset } from "./core/settings-store.js";
import { resolveRouteProjection } from "./core/route-groups.js";
import { PERSONAL_TENANT, resolveProfile } from "./core/profile.js";
import {
  type Account,
  type UsersFile,
  accountDataDir,
  activeUser as activeUserOf,
  changePassword,
  checkPasswordPolicy,
  claimExistingData,
  createUser,
  deleteUser,
  loadUsers,
  loginUser,
  logoutUser,
  needsClaim,
  renameUser,
  usersFileExists,
} from "./core/accounts.js";
import { readMcpCatalog, toolsVisibleToExpert } from "./plugins/enterprise/domain-binding.js";
import {
  listSecurityAudit,
  clearSecurityAudit,
  exportSecurityAudit,
} from "./plugins/enterprise/security-audit.js";
import { backupRoot } from "./core/auto-backup.js";
import {
  DEFAULTS as DEFAULT_WINDOW_BOUNDS,
  extractWindowState,
  resolveWindowState,
  type StateFileShape,
  type WinBounds,
} from "./core/window-state.js";
import { probeDocker, probeImage, describeIsolation } from "./core/sandbox-exec.js";
import { DEFAULT_SANDBOX_CONFIG } from "./core/sandbox-policy.js";
import { runGoalCheck } from "./plugins/enterprise/goal-check.js";
import { GoalObserveStore } from "./plugins/enterprise/goal-observe.js";
import {
  envLocalCandidates,
  gatewaySignature,
  readEnvLocalFrom,
  type GatewayConfig,
} from "./core/gateway.js";
import { isLocalEndpoint, judgeConfigured, judgeProbe } from "./core/credential-status.js";
import {
  isSessionModelPinned,
  resolveSessionGateway,
  sessionGatewaySignature,
} from "./core/session-model.js";
import { probeGateway } from "./core/gateway-probe.js";

/**
 * 是否加载开发服务器。
 *
 * 不能只用 `!app.isPackaged`：用 `electron .` 直接跑未打包目录时
 * isPackaged 也是 false，但它并没有 vite dev server 在跑 —— 会白屏并报
 * ERR_CONNECTION_REFUSED。这里改成显式开关，默认加载 dist2 构建产物。
 */
const useDevServer = process.env.CEREBRO_DEV_SERVER === "1";

/** 独立窗口通过 `--conversation=<id>` 指定要打开的会话，不继承主窗口当前会话。 */
function conversationFromArgv(argv: string[]): string {
  const hit = argv.find((a) => a.startsWith("--conversation="));
  const id = hit?.slice("--conversation=".length) ?? "";
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : "";
}

/**
 * 当前正在看的 Runtime。
 *
 * 同一应用里可以有多条会话同时在跑或等审批。那些运行时留在
 * `parked` 里，不因为切走就被拆掉。事件只从当前这条送给界面。
 */
let runtime: RuntimeHost | null = null;

/**
 * 审批收件箱登记表（设计方案 P1）：「哪些会话挂着待决审批」的指针表。
 * 纯内存；登记在 attachProxyEventSinkTo 咽喉点（可见性过滤之前），
 * 移除靠 approval-resolved 事件流 + 会话拆除时的 removeConversation。
 */
const approvalInbox = new ApprovalInboxRegistry();

/**
 * 写冲突注册表（设计方案 P3）：只缓存 cwd → 仓库根，**不存会话名册**。
 * 冲突判定在审批事件到达时按当前存活会话实时算——会话死了自然不算，
 * 不需要在 drop/reap/恢复每条路径上清理（幽灵提示比没有提示更糟）。
 */
const workspaceRegistry = new WorkspaceRegistry();

/** 会写文件/执行命令的工具：写冲突提示只挂这些工具的审批卡（读路径不打扰）。 */
const WRITE_CONFLICT_TOOLS = /^(bash|powershell|write|edit|patch|multiedit|apply_patch)$/i;

/**
 * 写冲突判定（提示与强制隔离共用同一份结论）。
 *
 * 输入会话 cwd → git 仓库根（WorkspaceRegistry 缓存）→ 与当前**存活**
 * 会话的仓库根比对，排除自身。注册表不存会话名册：会话死了自然不算，
 * 幽灵冲突结构性不存在。
 */
function computeWriteConflict(
  convId: string,
  ws: string,
): WriteConflict | null {
  if (!ws) return null;
  const sessions = allConversationIds()
    .map((id) => ({ convId: id, workspace: runtimeForConversation(id)?.workspace ?? "" }))
    .filter((s) => s.workspace);
  return workspaceRegistry.findConflict(convId, ws, sessions);
}

/**
 * 治理观察口（多会话治理 P1/P2 的唯一登记点）。
 *
 * 宿主侧对治理事件不缓冲、proxy 侧绕过静音——停放会话的审批卡与
 * 后台任务变更实时到达这里，渲染转发 sink 停不停都不影响。
 * key 是宿主登记键（带项目前缀），approvalInbox.observe 内部归一化。
 */
setGovernanceEventSink((key, e) => {
  approvalInbox.observe(key, e as Extract<RuntimeEvent, { type: "approval-request" | "approval-resolved" }>);
  if (e.type === "approval-request" || e.type === "approval-resolved") {
    win?.webContents.send("inbox:updated");
  }
  if (e.type === "bg-tasks-changed") {
    win?.webContents.send("tasks:updated");
  }
  /**
   * 面板事件推送（T2：推信号、拉数据）。这里只广播事件名，零数据载荷——
   * 面板收到后自行走 panel:data 拉数据，通道里没有可偷的东西。
   * 挂在治理观察口而非 pushFrom：面板是全局的，要收所有会话的
   * 轨迹信号（含停放会话），pushFrom 的 source!==runtime 过滤会吞掉它们。
   */
  if (e.type === "trace-updated") {
    win?.webContents.send("panel:event", { name: "trace-updated" });
  }
  /**
   * 写冲突黄条（设计方案 P3 / A5）：写类工具的审批卡上提示
   * 「该仓库正被别的会话使用」。
   *
   * **只提示不拦截**——并行写同一仓库是合法操作（用户可能就是想这样），
   * 提示改不了任何审批语义，决策仍走 resolveApproval 单一路径。
   * 检测挂在审批事件上（稀疏的人机决策点），不轮询、不挂读路径。
   */
  if (e.type === "approval-request" && WRITE_CONFLICT_TOOLS.test(e.tool ?? "")) {
    const convId = key.split("::").pop() || key;
    const rt = runtimeForConversation(convId);
    const ws = rt?.workspace ?? "";
    const conflict = computeWriteConflict(convId, ws);
    if (conflict) {
      win?.webContents.send("approval:hint", {
        convId,
        id: e.id,
        text:
          `仓库 ${conflict.repoRoot} 正被会话 ${conflict.others.join("、")} 使用，` +
          `并行写入可能互相卷提交或抢 index.lock。建议 /worktree <分支> 派生隔离（原会话不受影响）。`,
      });
    }
  }
});

/**
 * 强制隔离判定（conflict-query 回程 handler）：宿主写闸在升级为 ask
 * 前问主进程「这个 cwd 的仓库是否与其他存活会话共持」。与提示共用
 * computeWriteConflict——提示说冲突、闸说没冲突（或反之）都是语义分裂。
 */
setProxyConflictQueryHandler(async (convId, cwd) => {
  const c = computeWriteConflict(convId, cwd);
  /* 回包统一 ConflictAnswer 形态（conflict 显式布尔——宿主闸按它判定）。 */
  return c ? { conflict: true, others: c.others, repoRoot: c.repoRoot } : null;
});

/**
 * 统一调用入口 —— 兼容「直连实例」与「进程代理」两种 runtime。
 *
 * 会话可以活在两种形态里：
 *   · 直连：主进程里就是 PiRuntime 实例，`rt.prompt(x)` 直接调；
 *   · 代理（ADR-0017）：主进程只拿到 utilityProcess 的代理对象，它只暴露
 *     `call(method, ...args)`，没有 prompt/steer/abort 这些同名方法。
 *
 * 调用点写死任一种都会在另一种形态下运行时报错：写直调，代理上 TypeError
 * 且常被 handler 的 try/catch 吞成静默失败；写 call()，直连实例上同样
 * TypeError。这层转发让同一份代码在两种形态下都能工作。
 *
 * 代理收尾后可以把这里收窄成纯 call()，调用点不用再改。
 */
async function callRuntime<T = unknown>(
  rt: unknown,
  method: string,
  ...args: unknown[]
): Promise<T> {
  const viaCall = (rt as { call?: (m: string, ...a: unknown[]) => Promise<T> }).call;
  if (typeof viaCall === "function") {
    return await viaCall.call(rt, method, ...args);
  }
  const fn = (rt as Record<string, (...a: unknown[]) => T>)[method];
  if (typeof fn !== "function") {
    throw new Error(`运行时没有方法 ${method}`);
  }
  return await fn.apply(rt, args);
}
const parked = new Map<string, RuntimeHost>();
/**
 * 会话宿主进程登记表（ADR-0017）。
 *
 * key 与 parked 相同（conversationKey）。每条被停放/待接回的会话都有
 * 一个活着的 utilityProcess；runtime 字段的那条也不例外（createRuntime
 * 时就登记）。宿主崩溃时在这里收到通知并做清场。
 */
const sessionHosts = new Map<string, RuntimeLike>();
/**
 * 整份应用一个会话宿主（ADR-0018）。
 *
 * 侧栏几十上百条是磁盘记录。正在看、正在跑、等审批的会话是这个进程里的
 * AgentSession，不是各占一个 Node。切走不新建进程。
 */
let sharedSessionProc: UtilityProcess | null = null;
/**
 * 钉了会话级模型的 runtime（parkKey 短 id）。
 *
 * 这些会话有自己的 key / baseUrl，既不能被全局 gateway 热更覆盖，也不能在
 * 全局 gateway 变更时跟普通会话一起拆掉。判断只认短 id，和 parked / sessionHosts
 * 的两套键都能对上。
 */
const pinnedSessionKeys = new Set<string>();
/**
 * 会话级模型独占的宿主进程。
 *
 * Pi 的 provider 目录用 `$CEREBRO_LLM_API_KEY` 从 process.env 取 key，而 env 是
 * **进程级**的。两条不同 key 的会话若共享宿主，后启动的那条会把前一条的 key
 * 冲掉——界面显示各用各的，请求却都带最后一把 key。所以钉了模型的会话一律
 * 独立进程；普通会话继续共享宿主，不牺牲原来的启动速度。
 */
const dedicatedHostProcs = new WeakSet<UtilityProcess>();
/**
 * 同时留在宿主里的会话上限。
 *
 * 超过才拆最久没碰、且不忙的那几条对象。拆的是会话，不是进程。
 * 正在看 / 正在跑 / 等审批的不拆。历史在磁盘，下次打开再 init。
 * 12 会把「切走但仍在跑」的并行会话拆掉；对齐到侧栏能同时挂的量级。
 */
const MAX_SESSION_HOSTS = 64;
/**
 * 当前所有活着的 runtime 是按哪一份网关配置建的。
 *
 * 设置页改 key / 地址 / 模型后，这份指纹会变。变了就必须把旧 runtime 全拆掉
 * 重建：Pi 的 provider 目录与 pinnedModel 在 start() 时固化，热更只能换 key，
 * 换不了模型与端点。不记录这份指纹，就会命中「复用 parked runtime」分支，
 * 界面显示「已生效」而请求仍走旧配置 —— 静默失败是最难排查的那种。
 */
let appliedGatewaySignature = "";

/**
 * 会话列表的最近一份有效快照。
 *
 * ADR-0017 后新建会话要经历「旧宿主 kill → 新宿主 init」的空窗（几百 ms
 * 到数秒），期间 runtime 为 null。侧栏每秒轮询这份列表，空窗里返回 []
 * 会让侧栏闪空、也让前端「切出另一条会话」的判定失败（status-e2e 实测）。
 * 用上一份快照兜住，只清 active。
 */
let lastConversations: ConversationSnapshot[] = [];

/**
 * 正在创建中的宿主目标（`conversationKey` 形态）。
 *
 * createRuntime 是 await 的：init 期间 runtime 仍是 null，而前端在这个
 * 窗口期问「现在看的是哪条」，答案必须是 start 的目标，不是旧缓存。
 * 建完即清空，之后一律以 runtime.conversationKey() 为准。
 */
let pendingStartKey: string | null = null;

/** 每个活着的运行时都能看见其它会话，侧栏才不会只显示当前这一条的状态。 */
function linkPeers(): void {
  const all = [...parked.values()];
  if (runtime) all.push(runtime);
  for (const rt of all) rt.peerRuntimes = all.filter((other) => other !== rt);
}

/**
 * 在独立宿主进程里建一条 runtime（ADR-0017 治本方案）。
 *
 * 替代原先的 `new PiRuntime(...)` 直构造：worker 池 / createAgentSession
 * 的进程级副作用被进程边界挡住，任意两条会话可以同时在跑，互不 abort。
 *
 * opts 与原构造完全同源；onExpertGrew 这种函数回调不能过 postMessage，
 * 转成宿主内的 `call("persistExpertGrew")` 回传主进程落盘。
 */
function forgetSharedHost(): void {
  sharedSessionProc = null;
}

/** 换网关 / 换账户：会话对象和宿主进程一起拆，避免下一条 init 复用旧配置的 Node。 */
function killSharedHost(): void {
  const proc = sharedSessionProc;
  forgetSharedHost();
  try {
    proc?.kill();
  } catch {
    /* 已退出 */
  }
}

async function createRuntime(hostOpts: {
  tenantId: string;
  conversationId: string;
  trust: TrustLevel;
  cwd?: string;
  projectId?: string;
  /** 这条会话真正生效的网关（会话覆盖优先，没配才是全局 gateway）。 */
  gateway: GatewayConfig | null;
  /** 是否钉了会话级模型。钉住的会话独占进程，避免不同 key 共享 process.env。 */
  pinned: boolean;
}): Promise<RuntimeHost> {
  const key = hostOpts.projectId
    ? `${hostOpts.projectId}::${hostOpts.conversationId}`
    : hostOpts.conversationId;
  /* 普通会话继续共享宿主；会话级模型各自独占进程，凭据才不会互相冲掉。 */
  const reuse = hostOpts.pinned ? undefined : sharedSessionProc;
  let spawnedProc: UtilityProcess | null = null;
  const proxy = spawnSessionHost({
    conversationId: key,
    shared: reuse ? { proc: reuse } : undefined,
    onClose: (code) => {
      /**
       * 共享宿主退出 = 里面每条会话一起断。每条代理都会走到这里。
       * 正在看的那条立刻按磁盘历史重开；切走的那几条也排进同一条恢复链。
       * 不在这里只报一句「已终止」就停下。
       */
      sessionHosts.delete(key);
      forgetPinnedRuntime(proxy as unknown as RuntimeHost);
      const wasViewing = runtime != null && (runtime as unknown as RuntimeLike).conversationKey?.() === key;
      if (wasViewing && !isPinnedRuntime(runtime)) runtime = null;
      else parked.delete(key);
      /*
       * 每条代理都会收到同一次进程退出。只有还握着宿主句柄的那条负责恢复，
       * 其余只清自己的登记，避免同一场崩溃排进好几条恢复链。
       * 共享宿主里没有钉模型的会话：它 own 进程，这里只清它自己那一条。
       */
      const intentional = (proxy as unknown as { __cortexIntentionalKill?: boolean }).__cortexIntentionalKill === true;
      if (sharedSessionProc != null && sharedSessionProc === spawnedProc) {
        forgetSharedHost();
        for (const [stored, pr] of [...parked.entries()]) {
          if (pinnedSessionKeys.has(stored)) continue;
          parked.delete(stored);
          sessionHosts.delete(stored);
        }
        if (runtime && !isPinnedRuntime(runtime)) runtime = null;
        const lost = [...sessionHosts.keys()]
          .filter((id) => id !== key && !pinnedSessionKeys.has((id.split("::").pop() || id)));
        if (!intentional) scheduleHostRecovery(key, lost, code);
      } else if (hostOpts.pinned && spawnedProc && dedicatedHostProcs.has(spawnedProc) && !intentional) {
        scheduleHostRecovery(key, [], code);
      }
      linkPeers();
    },
  });
  spawnedProc = (proxy as unknown as { __proc?: UtilityProcess }).__proc ?? null;
  if (hostOpts.pinned && spawnedProc) dedicatedHostProcs.add(spawnedProc);
  if (!reuse && !hostOpts.pinned) sharedSessionProc = spawnedProc;

  const rt = proxy as unknown as RuntimeHost;
  sessionHosts.set(key, proxy);
  touchHost(rt);
  attachProxyEventSinkTo(proxy, (e) => pushFrom(rt, e, key));

  /**
   * init 是一次性握手，不能用长任务上限（12h）等它：宿主侧任何早期失败
   * （例如 import 崩了）都会让界面永久停在「正在启动」，用户完全没有线索。
   * 60s 足够 SDK 冷启动，超时就报清楚是哪一步。
   */
  await Promise.race([
    proxy.call("init", {
    tenantId: hostOpts.tenantId,
    conversationId: hostOpts.conversationId,
    trust: hostOpts.trust,
    cwd: hostOpts.cwd,
    projectId: hostOpts.projectId,
    gateway: hostOpts.gateway ?? undefined,
    fallbackChain: resolveRouteProjection(settings).chain,
    routeStrategy: resolveRouteProjection(settings).strategy,
    savedModels: settings.models ?? [],
    memoryEnabled: settings.memoryEnabled !== false,
    memoryAutoExtract: settings.memoryAutoExtract !== false,
    skillWriteApproval: settings.skillWriteApproval !== false,
    skillFlywheel: {
      enabled: settings.skillFlywheel?.enabled === true,
      budget: settings.skillFlywheel?.budget ?? 40,
    },
    activeAgentId: settings.activeAgentId,
    conversationAgents: settings.conversationAgents ?? {},
    /* 授权范围随 settings 经 opts 传入（与 security / policy 同一口径）。 */
    engagement: settings.engagement,
    sessionPrune: {
      enabled: settings.sessionPruneEnabled !== false,
      keepRecent: settings.sessionPruneKeepRecent,
      maxCharsPerResult: settings.sessionPruneMaxChars,
    },
    proactiveCompactPct: settings.proactiveCompactPct,
    security: settings.security,
    policy: settings.policy,
    workGraphEnabled: settings.workGraphEnabled === true,
    userDataDir: app.getPath("userData"),
    /**
     * onExpertGrew 无法过进程边界：宿主侧把它转成 call("persistExpertGrew")。
     * 主进程收到后走与原先闭包完全相同的 attachSkillToExpert 逻辑。
     */
    }),
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error("会话宿主初始化超时（60s）")), 60_000);
      /* 不让计时器吊住进程退出 */
      (t as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
  return rt;
}

/**
 * 宿主崩溃后的恢复链。
 *
 * 正在看的那条先 init，再按原顺序恢复切走的。恢复失败的留在磁盘，
 * 不把整份列表标成终止。同一时刻只跑一条链，避免崩溃风暴里叠几次 fork。
 */
let recoveringHost = false;
const recoveryQueue: Array<{ viewing: string; parked: string[]; code: number }> = [];

function scheduleHostRecovery(viewing: string, parkedKeys: string[], code: number): void {
  recoveryQueue.push({ viewing, parked: parkedKeys, code });
  void drainHostRecovery();
}

async function drainHostRecovery(): Promise<void> {
  if (recoveringHost) return;
  recoveringHost = true;
  try {
    while (recoveryQueue.length > 0) {
      const job = recoveryQueue.shift();
      if (!job) break;
      win?.webContents.send("pi:event", {
        type: "error",
        message: `会话宿主异常退出（code ${job.code}）。正在按磁盘历史恢复 ${1 + job.parked.length} 条会话，不会整份丢弃。`,
      });
      const reopen = async (key: string, watch: boolean) => {
        const parts = key.split("::");
        const conversationId = parts.pop() || key;
        const projectId = parts.length > 0 ? parts.join("::") : undefined;
        try {
          const pinned = isSessionModelPinned(settings, conversationId);
          const rt = await createRuntime({
            tenantId: identity.tenantId,
            conversationId,
            trust: settings.trust,
            ...(projectId ? { projectId } : {}),
            gateway: resolveSessionGateway(settings, conversationId),
            pinned,
          });
          if (pinned) pinnedSessionKeys.add(parkKey(rt));
          if (watch) runtime = rt;
          else parkRuntime(rt);
        } catch (e) {
          console.error(`[cerebro] 恢复会话 ${key} 失败：${(e as Error).message}`);
        }
      };
      await reopen(job.viewing, true);
      for (const key of job.parked) await reopen(key, false);
      linkPeers();
    }
  } finally {
    recoveringHost = false;
  }
}

/** proxy 的事件出口 → pushFrom。供 createRuntime / 事件转发层使用。 */
function attachProxyEventSinkTo(proxy: RuntimeLike, fn: (e: RuntimeEvent) => void): void {
  /**
   * 这是渲染转发 sink：停放时会被 setEventSink(null) 停掉，属正常行为。
   * 收件箱登记与任务变更推送**不在这里**——它们挂在治理观察口
   * （setGovernanceEventSink）上，与渲染转发解耦：停放会话的审批卡
   * 与后台任务变更恰恰发生在 sink 静音期间，观察口不能跟着断流。
   */
  (proxy as unknown as { setEventSink(fn: (e: RuntimeEvent) => void): void }).setEventSink(fn);
}

/**
 * 停放键必须和侧栏会话 id 一致。
 *
 * 运行时内部键带项目前缀，而「查看会话」只传侧栏上的 id。
 * 两边对不上时，切回会新建一份运行时，原来那张审批卡留在被拆掉的那份里。
 */
function parkKey(rt: RuntimeHost): string {
  return rt.conversationKey().split("::").pop() || rt.conversationKey();
}

/** 这条 runtime 是否钉了会话级模型（全局 gateway 操作必须跳过它）。 */
function isPinnedRuntime(rt: RuntimeHost | null | undefined): boolean {
  return Boolean(rt && pinnedSessionKeys.has(parkKey(rt)));
}

function forgetPinnedRuntime(rt: RuntimeHost | null | undefined): void {
  if (rt) pinnedSessionKeys.delete(parkKey(rt));
}

/**
 * 主动拆 runtime 时打标：宿主 onClose 收到 code 0，和"崩溃退出"要分开。
 * 不分开的话，改一次会话模型就会触发一次「宿主异常退出，正在恢复」，
 * 恢复链和紧随其后的 start() 抢着建同一条会话。
 */
function killRuntimeIntentionally(rt: RuntimeHost): void {
  (rt as unknown as { __cortexIntentionalKill?: boolean }).__cortexIntentionalKill = true;
  /* 会话拆了，收件箱里它名下的待决审批也不存在了。 */
  const ck = rt.conversationKey();
  if (ck) approvalInbox.removeConversation(ck.split("::").pop() || ck);
  rt.kill();
}

/** 登记键和侧栏 id 是同一条会话。登记键在 spawn 时写死，不跟 ready 回包走。 */
function registeredKeyMatches(key: string, id: string): boolean {
  return key === id || key.endsWith(`::${id}`);
}

function registeredKeyFor(rt: RuntimeHost | null | undefined): string | null {
  if (!rt) return null;
  for (const [key, host] of sessionHosts.entries()) {
    if (host === (rt as unknown as RuntimeLike)) return key;
  }
  return null;
}

/**
 * 按侧栏 id 找这条会话自己的 runtime。正在看的和停放中的都算，不要求切过去。
 *
 * 必须先信 sessionHosts 的登记键。共享宿主只有一条端口，正在看的代理
 * 若收下了别人的 ready，conversationKey() 会被盖成目标 id。
 * 先 matches(runtime) 就会把后台会话的审批打到当前画面上。
 */
function runtimeForConversation(conversationId: string): RuntimeHost | null {
  const id = conversationId.trim();
  if (!id) return null;
  for (const [key, rt] of sessionHosts.entries()) {
    if (registeredKeyMatches(key, id)) return rt as unknown as RuntimeHost;
  }
  const matches = (rt: RuntimeHost | null | undefined) => {
    if (!rt) return false;
    const key = rt.conversationKey();
    return registeredKeyMatches(key, id) || parkKey(rt) === id;
  };
  if (matches(runtime)) return runtime;
  for (const rt of parked.values()) {
    if (matches(rt)) return rt;
  }
  return null;
}

function parkRuntime(rt: RuntimeHost): void {
  parked.set(parkKey(rt), rt);
  /*
   * 必须传 null，不能传空函数。
   * 代理把「有没有 sink」翻译成宿主的 eventSinkOff / eventSinkOn。
   * 空函数仍是有 sink：后台会话的事件会继续灌进这条代理，
   * 切回来时再打进当前画面。
   */
  rt.setEventSink(null);
  touchHost(rt);
  /* 切走后再收，不在停放的同步路径上 await：判定要问宿主忙不忙。 */
  void reapIdleHosts();
}

/**
 * 全部存活会话的侧栏 id（多会话治理 P2：任务面板的聚合范围）。
 * 宿主登记表、停放表、当前正在看的三处取并集——停放会话的后台任务
 * 正是要被面板捞起来的，只看当前 runtime 等于没做聚合。
 */
function allConversationIds(): string[] {
  const ids = new Set<string>();
  for (const key of sessionHosts.keys()) ids.add(key.split("::").pop() || key);
  for (const key of parked.keys()) ids.add(key);
  const cur = runtime ? parkKey(runtime) : "";
  if (cur) ids.add(cur);
  return [...ids];
}

/**
 * 宿主最近一次被打开 / 停放的时间。按进程对象记，不按键：
 * sessionHosts 用 conversationKey，parked 用侧栏短 id，两套键对不上。
 */
const hostTouchedAt = new WeakMap<RuntimeHost, number>();

function touchHost(rt: RuntimeHost): void {
  hostTouchedAt.set(rt, Date.now());
}

/**
 * 回收空闲停放宿主，把活进程数压回上限。
 *
 * 对齐 WorkBuddy：列表里的会话是磁盘记录，不是进程。这里只杀
 * 「已经切走、也不在跑、也不在等确认」的宿主。正在看的留下——
 * 用户还在这条上，杀了下一拍发送就没有 runtime。
 * 忙态问不到（宿主刚起、RPC 失败）就当忙，宁可多留一个进程。
 * 历史在磁盘上，下次打开走 createRuntime，不靠这份进程接回。
 */
let reapingHosts = false;
let reapQueued = false;

async function reapIdleHosts(): Promise<void> {
  if (reapingHosts) {
    reapQueued = true;
    return;
  }
  reapingHosts = true;
  try {
    do {
      reapQueued = false;
      await reapIdleHostsOnce();
    } while (reapQueued && sessionHosts.size > MAX_SESSION_HOSTS);
  } finally {
    reapingHosts = false;
  }
}

async function reapIdleHostsOnce(): Promise<void> {
  if (sessionHosts.size <= MAX_SESSION_HOSTS) return;
  const idle: RuntimeHost[] = [];
  for (const rt of new Set(parked.values())) {
    if (rt === runtime) continue;
    let busy = true;
    try {
      busy = await rt.call<boolean>("sessionBusy");
    } catch {
      busy = true;
    }
    /*
     * await 期间用户可能已经切回这条。问完再看一眼：
     * 不在 parked 里、或已经是当前视图，就不能杀。
     */
    if (busy || rt === runtime || ![...parked.values()].includes(rt)) continue;
    idle.push(rt);
  }
  idle.sort((a, b) => (hostTouchedAt.get(a) ?? 0) - (hostTouchedAt.get(b) ?? 0));
  let over = sessionHosts.size - MAX_SESSION_HOSTS;
  const killed = new Set<RuntimeHost>();
  for (const rt of idle) {
    if (over <= 0) break;
    if (rt === runtime || killed.has(rt) || ![...parked.values()].includes(rt)) continue;
    killed.add(rt);
    forgetPinnedRuntime(rt);
    for (const [stored, item] of [...parked.entries()]) {
      if (item === rt) parked.delete(stored);
    }
    for (const [key, host] of [...sessionHosts.entries()]) {
      if (host === (rt as unknown as RuntimeLike)) sessionHosts.delete(key);
    }
    /* 共享宿主：这里拆的是这条会话，不是整个 Node。 */
    killRuntimeIntentionally(rt);
    over--;
  }
  if (killed.size > 0) linkPeers();
}

/**
 * 切回时按侧栏 id 找。
 *
 * 项目会话的键是 `项目::会话`。项目对不上就不要接：
 * 两个项目里的同名会话接错，审批卡会留在另一边。
 */
function takeParked(conversationId: string, projectId?: string): RuntimeHost | undefined {
  const matches = [...parked.entries()].filter(([, rt]) => {
    const key = rt.conversationKey();
    return key === conversationId || key.endsWith(`::${conversationId}`);
  });
  const wanted = projectId
    ? matches.filter(([, rt]) => rt.conversationKey().startsWith(`${projectId}::`))
    : matches;
  /*
   * 没带项目时，只有唯一一条同名会话才接。
   * 两条同名就不要猜，猜错会把审批卡留在另一边。
   */
  if (wanted.length !== 1) return undefined;
  const [storedKey, rt] = wanted[0];
  parked.delete(storedKey);
  return rt;
}
let win: BrowserWindow | null = null;
/** 从右侧栏「在新窗口打开」拉起的文件预览窗。关掉主窗时一起关，不留孤儿。 */
const previewWindows = new Set<BrowserWindow>();
/**
 * 设置是独立窗口，不是主界面里的一页。
 * 单例：再点设置只把已有窗口拉到前台并切分区，不叠第二个。
 */
let settingsWindow: BrowserWindow | null = null;
let settings: Settings = DEFAULT_SETTINGS;

/**
 * 安全加固（首次安全审计 M1）：IPC 调用必须来自本应用自己的窗口。
 *
 * `BrowserWindow.fromWebContents(e.sender)` 为 null 的调用方不是 BrowserWindow ——
 * 典型是内嵌浏览器的 WebContentsView（加载任意网页）、或 utilityProcess 代理。
 * 这些进程绝不能调用审批 / shell / 凭据写入这类高危 handler。
 * 注意：这一层挡的是"跨进程越权"，挡不住已被 XSS 攻陷的本应用窗口 ——
 * 后者由审批 nonce 那层负责抬高门槛，二者叠加。
 */
function isAppWindowSender(e: Electron.IpcMainInvokeEvent): boolean {
  const w = BrowserWindow.fromWebContents(e.sender);
  return Boolean(w && !w.isDestroyed());
}

/**
 * 会话身份。profile 语义（electron/core/profile.ts）：
 *
 *   · personal（默认）—— 无 CEREBRO_TENANT_ID 时 tenantId 为空串，
 *     工作区落 `~/{Cortex,Cerebro}Workspace/local/_conversations/{conv}`，
 *     不要求任何企业概念。个人用户开箱即用。
 *   · enterprise —— CEREBRO_PROFILE=enterprise（或非 local 的 CEREBRO_TENANT_ID）
 *     即企业部署，tenantId 必填，全部租户隔离/fail-closed 行为不变。
 *
 * 硬编码兜底 "tenant-east-gov" 已移除：那是把企业演示值塞给所有用户的
 * C 类问题（个人用户莫名出现在一个gov租户里）。
 *
 * ## 账户体系接管（ADR-0016 P1）
 *
 * `activeAccount` 非空时，它**覆盖**环境变量推导的身份：
 * `identity.tenantId` 取账户的 `workspaceKey`（落点是 `{ws}/<workspaceKey>/`），
 * 设置文件改读 `userData/accounts/<id>/`。未登录时保持空串 ——
 * 那是 personal 语义的合法态（落 `local/`），不是错误。
 */
const identity = {
  tenantId: process.env.CEREBRO_TENANT_ID || "",
  conversationId: process.env.CEREBRO_CONVERSATION_ID || `task-${Date.now()}`,
  projectRoot: process.env.CEREBRO_PROJECT_ROOT || undefined,
};

/**
 * 当前登录的本机账户。null = 未登录。
 *
 * 只在 `whenReady` 里由 `enterAccounts()` 赋值，登录/切换/登出时更新。
 * **唯一** 的账户真相在本进程内就是这一个变量，磁盘真相是 `users.json`。
 */
let activeAccount: Account | null = null;

/**
 * 每账户设置目录。
 *
 * 未登录时回落到 userData 根：登录前的设置读写（统计、窗口状态等）
 * 需要一个能落盘的地方，而那时还没有"谁"可供分区。
 */
function settingsDir(): string {
  const base = app.getPath("userData");
  if (!activeAccount) return base;
  const dir = accountDataDir(base, activeAccount.id);
  return dir || base;
}

/**
 * 安全修复（首次安全审计 M5）：网关 apiKey 用系统钥匙串加密后落盘。
 * safeStorage 不可用时返回 null —— 此时 settings-store 落明文，UI 的
 * credentialStoreSecure 会如实显示"未接入系统钥匙串"，不假装有保护。
 */
function settingsCipher(): import("./core/settings-store.js").SettingsCipher | undefined {
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined;
    return {
      encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
      decrypt: (blob) => safeStorage.decryptString(Buffer.from(blob, "base64")),
    };
  } catch {
    return undefined;
  }
}

/** 读设置（每账户）。 */
function readSettings(): Settings {
  return loadSettings(settingsDir(), settingsCipher());
}

/** 写设置（每账户）。所有落盘调用都应该走这里，不要再直接 saveSettings(getPath)。 */
function writeSettings(next: Settings): Settings {
  return saveSettings(settingsDir(), next, settingsCipher());
}

/**
 * 把账户状态同步到 `identity`。
 *
 * 这是"账户 → 会话路径"的唯一转换点。`pi-runtime` 的 `userKey()` 吃的是
 * `identity.tenantId`，所以这里填 `workspaceKey` 就等于把会话落到
 * `{ws}/<workspaceKey>/`，不需要改路径算法（ADR-0016 §2.1）。
 */
function applyAccountToIdentity(account: Account | null): void {
  activeAccount = account;
  identity.tenantId = account ? account.workspaceKey : (process.env.CEREBRO_TENANT_ID || "");
}

/**
 * 还有没做完的事（含停在审批卡上）——用于**拆 runtime 之前**。
 *
 * 拆掉一份还挂着确认卡的实例，那张卡就永远回不来了；所以等确认也算忙。
 * 但不要拿这个判定去拦「新建另一条会话」，见 anyRuntimeExecuting。
 */
/** 只读历史用的项目根。清单里没有这个项目就当未归属，不猜路径。 */
function projectRootFor(projectId: string, tenantId: string): string | undefined {
  const id = projectId.trim();
  /**
   * personal 模式（无租户）也得能按项目打开历史会话。
   * 项目清单在 `{ws}/local/_projects.json`（见 pi-runtime.userKey），
   * 这里若因 tenantId 为空直接返回 undefined，点项目里的会话就会
   * 落到「未归属」——文件工具 cwd 与侧栏归属对不上。
   */
  const user = tenantId.trim() || PERSONAL_TENANT;
  if (!id) return undefined;
  try {
    const file = path.join(CEREBRO_WORKSPACE, user, "_projects.json");
    if (!fs.existsSync(file)) return undefined;
    const hit = sanitizeStore(JSON.parse(fs.readFileSync(file, "utf8"))).projects.find((p) => p.id === id);
    return hit?.root;
  } catch {
    return undefined;
  }
}

/**
 * 忙 / 执行判定（ADR-0017 后为异步 RPC）。
 *
 * 状态源在宿主进程里，这里 await 逐条宿主询问。两个调用点
 * （pi:start 网关重建、pi:prompt 拦截）都已是 async，不引入新竞态。
 * 宿主崩溃 / 未 init 的代理按空闲处理（不拦真实用户操作）。
 */
async function anyRuntimeBusy(opts?: { skipPinned?: boolean }): Promise<boolean> {
  const all = [...(runtime ? [runtime] : []), ...parked.values()]
    .filter((rt) => !(opts?.skipPinned && isPinnedRuntime(rt)));
  for (const rt of all) {
    try {
      if (await rt.call<boolean>("sessionBusy")) return true;
    } catch {
      /* 宿主不可达 = 不忙 */
    }
  }
  return false;
}

/**
 * 网关重建被挡住时，告诉用户是哪几条还在跑。
 *
 * 只回「还有会话正在执行」没有用：那条会话在侧栏里，人在设置页
 * 看不见停止按钮，只能关掉整个窗口。名字从会话目录的标题来，
 * 没有标题就用 id 后几位。
 */
async function busySessionLabels(opts?: { skipPinned?: boolean }): Promise<string[]> {
  const all = [...(runtime ? [runtime] : []), ...parked.values()]
    .filter((rt) => !(opts?.skipPinned && isPinnedRuntime(rt)));
  const labels: string[] = [];
  for (const rt of all) {
    try {
      if (!(await rt.call<boolean>("sessionBusy"))) continue;
    } catch {
      continue;
    }
    const id = rt.conversationKey().split("::").pop() || rt.conversationKey();
    let title = "";
    try {
      const list = await rt.call<Array<{ id: string; title?: string }>>("listConversations");
      title = list?.find((c) => c.id === id)?.title?.trim() || "";
    } catch { /* 列不出来就用 id */ }
    labels.push(title || id.slice(-8));
  }
  return labels;
}

async function anyRuntimeExecuting(): Promise<boolean> {
  const all = [...(runtime ? [runtime] : []), ...parked.values()];
  for (const rt of all) {
    try {
      if (await rt.call<boolean>("sessionExecuting")) return true;
    } catch {
      /* 宿主不可达 = 不执行 */
    }
  }
  return false;
}

/**
 * 忙时切换会把 runtime 置空（事件不能再推进只读视图），
 * 但侧栏的会话列表还要每秒刷新。列表本身与「正在看哪条」无关，
 * 用任意一条活着的运行时来算即可 —— 停放中的实例照样知道全部会话。
 *
 * ADR-0017：宿主进程会崩溃/被 kill，退出后的代理仍在 parked 里（要等
 * onClose 清理，而 onClose 只在下一轮事件循环跑）。对着死代理发 RPC 会
 * 直接回「宿主进程已退出」，侧栏列表与 conversations 一起空掉 —— 优先挑
 * alive() 的，一个都没有才退回当前条目。
 */
function anyLiveRuntime(): RuntimeHost | null {
  if (runtime && runtime.alive()) return runtime;
  for (const rt of parked.values()) {
    if (rt.alive()) return rt;
  }
  return runtime ?? [...parked.values()][0] ?? null;
}

/**
 * 等「当前会话的 runtime」就绪（新建会话的 init 窗口期用）。
 *
 * ADR-0017 后 pi:start 是 await 的：旧宿主 park、新宿主 init 期间 runtime
 * 为 null。这段窗口里进来的 RPC（prompt / 审批 / 快照）不该直接回
 * 「运行时未启动」—— 那是把正常的启动过程当成故障。
 * 有 pendingStartKey 才等；没有就立即返回当前状态。
 */
async function waitForRuntime(timeoutMs: number): Promise<boolean> {
  if (runtime) return true;
  if (!pendingStartKey) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    if (runtime) return true;
    if (!pendingStartKey) break; /* 创建失败或被取消，别白等 */
  }
  return Boolean(runtime);
}

/**
 * 展开右侧内置浏览器。
 *
 * 地址栏和 agent 的 open 都走这里。agent 跑在会话进程，没有窗口，
 * 所以通知不能只挂在 IPC handler 上。
 */
function showInAppBrowser(threadId: string, url: string): void {
  if (!url) return;
  win?.webContents.send("pi:event", { type: "browser-show", url, threadId });
}

/** 只有当前正在看的运行时才能往界面推事件。停在一边的会话继续跑，但不改当前画面。 */
function pushFrom(source: RuntimeHost, e: RuntimeEvent, registeredKey?: string) {
  /*
   * 共享宿主的事件必须再对一次登记键。
   * 只比代理对象不够：切走的回包如果被正在看的代理收下，
   * source 就是当前 runtime，后台审批卡会画进当前画面。
   * 登记键在 spawn 时写死，不跟 ready 回包走。
   */
  if (source !== runtime) return;
  /*
   * 切回来接事件槽时，登记键必须和当前画面是同一条。
   * 只比代理对象不够：共享端口上别人的回包若被这条代理收下，
   * source 就是当前 runtime，后台审批卡会画进当前画面。
   */
  /*
   * 2026-11-15：错误事件不走这层登记键比对。
   *
   * 402 / 额度不足 / 宿主 fatal 是终态，宁可多显示一条也不能漏：
   * 一旦被这里静默 return，用户就只看到自己刚发的那句和转圈。
   * 后台会话的错误仍由上面的 source !== runtime 拦住，不会串进当前画面。
   */
  if (registeredKey && e.type !== "error" && e.type !== "retry") {
    const currentId = runtime ? parkKey(runtime) : "";
    const sourceId = registeredKey.split("::").pop() || registeredKey;
    if (currentId && sourceId !== currentId) return;
  }
  win?.webContents.send("pi:event", e);
  /**
   * 审批卡发出时把窗口拽回前台。
   *
   * 卡钉在输入框上方也救不了"人在另一个应用里"的情况：卡会一直挂着，
   * 但没人看得见就等于没人能决定。flashFrame 在失焦时
   * 闪 Dock / 任务栏，已聚焦时是空操作，不会打扰正在看这张卡的人。
   */
  if (e.type === "approval-request" && win && !win.isDestroyed() && !win.isFocused()) {
    win.flashFrame(true);
    win.once("focus", () => win?.flashFrame(false));
  }
}

/**
 * 把预设真正应用到运行时。
 *
 * 「选择一个智能体」在这套架构里不是切换模型或切换进程，而是三件
 * **都能验证**的事：工具集（setActiveToolsByName）、信任级别（gateShell）、
 * 系统提示（before_agent_start 注入画像）。三者都改完再把 SDK 的真实
 * 状态读回来返回 —— 界面显示的是应用结果，不是应用意图。
 */
async function applyPreset(
  preset: AgentPreset,
  opts?: {
    /**
     * 是否让预设覆盖信任级别（默认覆盖，与历史行为一致）。
     *
     * 启动路径必须传 false：`pi:start` 允许显式指定 trust，而这条路径
     * 后面紧接着应用预设 —— 预设里存的是 full 时，会把刚指定的
     * partial 立刻改回去。
     *
     * 实测后果（2026-10-24）：以 `start({trust:"partial"})` 启动后，
     * snapshot.trust 变回 "full"，于是 bash **不经审批直接执行** ——
     * 用户以为自己在"部分信任"，实际是完全信任。这是安全语义的静默
     * 降级，比按钮失灵严重得多。
     */
    overrideTrust?: boolean;
  },
): Promise<{ activeTools: string[]; trust: TrustLevel; persona: string; skillDomains: string[] }> {
  if (!runtime) throw new Error("Pi Runtime 未启动");
  const overrideTrust = opts?.overrideTrust !== false;
  /**
   * session 没就绪就给出**可行动**的错误，而不是让下游抛一句
   * 无上下文的 "Pi Runtime 未启动"（这句会被 catch 成 warn，
   * 用户和日志都看不出"哪些东西没生效"）。
   */
  if (!runtime.hasSession) {
    throw new Error(
      "会话尚未就绪（runtime.start 未建出 session）：预设的工具集 / 信任 / persona / 技能域均未应用",
    );
  }
  const trust = overrideTrust ? preset.trust : ((await runtime.call<TrustLevel>("currentTrust")) ?? preset.trust);
  if (overrideTrust) await runtime.call("setTrust", preset.trust);
  /**
   * 底座语义：Cortex 编码（coding 预设）是所有专家的底层能力。
   *
   * 非 coding 专家的 persona 头部注入一段"底座声明"——让模型明确
   * 自己的编码/工具/检查点能力继承自 Cortex 编码底座，领域知识只是
   * 在其上叠加的方法论。没有这段声明，切换到方案专家后模型可能表现
   * 得"只会写方案"，连读文件都犹豫——那不是能力丢失，是身份认知丢失。
   * coding 预设本身不加（它就是底座）。
   */
  const BASE_IDENTITY = preset.id === "coding"
    ? ""
    : "你是 Cortex 编码底座上的领域专家：文件读写、代码编写、命令执行、" +
      "检查点回退等工程能力继承自 Cortex 编码智能体，请像编码智能体一样" +
      "主动使用工具完成任务；领域方法论只决定你『怎么把活干好』。\n\n";
  await runtime.call("setPersona", preset.id === "coding" ? preset.persona : BASE_IDENTITY + preset.persona);
  /**
   * 域 MCP 只在专家域命中时追加。
   * 未标域的服务器不注入；没有命中时，名字与预设逐项相同。
   * 连接仍由 Pi 读 mcp.json 完成，这里只决定这一轮看见哪些名字。
   */
  const mcpPath = await runtime.call<string>("mcpConfigPath");
  const visibleTools = toolsVisibleToExpert(
    preset.tools,
    readMcpCatalog(mcpPath),
    preset.domains,
  );
  const activeTools = await runtime.call<string[]>("setActiveTools", visibleTools);
  /**
   * 技能域跟着预设切换。
   *
   * 这是"切智能体后技能清单真的变"的唯一开关：`skillsOverride` 只在
   * reload 时执行，而 SDK 渲染系统提示时才去取 getSkills()。
   * 不调这一行，切到渗透智能体后 `<available_skills>` 仍是编码域那批，
   * 且界面上看不出任何异常。
   *
   * 失败不影响预设其余部分 —— 工具与信任已经生效，技能域是增强，
   * 不是安全边界（安全边界只有工具集 + trust）。
   */
  // 传用户覆盖索引：技能页"移到域"写的 settings.userSkillDomainIndex 要真实参与过滤，
  // 否则用户的归属调整只是存了数字（merge 顺序：frontmatter > 用户覆盖 > 出厂索引 > general）。
  await runtime.call("setSkillDomains", preset.domains, settings.userSkillDomainIndex);
  return { activeTools, trust, persona: preset.persona, skillDomains: preset.domains ?? [] };
}

function previewWindowUrl(query: string): string {
  if (process.env.CEREBRO_DEV_SERVER === "1") return `http://127.0.0.1:5173/?${query}`;
  return `file://${encodeURI(path.join(__dirname, "../dist2/index.html"))}?${query}`;
}

function createWindow() {
  // 受限宿主（CI / 某些沙箱）里 Chromium 的子进程沙箱会 init 失败，
  // 表现为 GPU/network service 反复崩溃。这是环境限制，不是应用缺陷。
  if (process.env.CEREBRO_DISABLE_CHROMIUM_SANDBOX === "1") {
    app.commandLine.appendSwitch("no-sandbox");
    app.commandLine.appendSwitch("disable-gpu");
    app.commandLine.appendSwitch("disable-dev-shm-usage");
  }

  /**
   * 窗口大小 = 上次关闭时的大小；首次启动（无状态文件）默认 1440x920 固定大小。
   *
   * 照 WorkBuddy 的 window-state.json 方案（asar shell-env-async.js 实证）：
   *   - 关闭时把 getNormalBounds + isMaximized/isFullScreen 存进
   *     userData/window-state.json（v2）。
   *   - 启动时读回；bounds 不在任何显示器工作区内（拔了显示器等）
   *     保留大小、位置回主屏居中。
   *   - 最大化/全屏不持久化撑满的尺寸：bounds 永远是"正常"大小，
   *     重开时用户看到的是上次自己拖的尺寸，而不是一整块屏。
   *
   * 之前是写死 1440x920 且每次 ready-to-show 强制居中 —— 用户调好的
   * 窗口大小/位置重启即丢，重开"感觉有点大"（用户反馈 2026-11-09）。
   */
  let savedBounds: WinBounds = {
    x: 0, y: 0, width: DEFAULT_WINDOW_BOUNDS.width, height: DEFAULT_WINDOW_BOUNDS.height,
  };
  let restoreMaximized = false;
  let restoreFullScreen = false;
  try {
    const statePath = path.join(app.getPath("userData"), "window-state.json");
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay().workArea;
    const state = resolveWindowState(
      fs.existsSync(statePath) ? fs.readFileSync(statePath, "utf-8") : null,
      displays,
      primary,
    );
    savedBounds = state.bounds;
    restoreMaximized = state.isMaximized;
    restoreFullScreen = state.isFullScreen;
    savedWindowState = extractPersistedStateShape(state);
  } catch {
    /* 状态读不到就走默认尺寸，不能挡启动 */
  }

  win = new BrowserWindow({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width,
    height: savedBounds.height,
    /**
     * 允许缩到较小尺寸并自适应：CSS 在 1180 / 980 两个断点收窄侧栏与
     * 面板。之前 minWidth 1100 卡死，用户把窗口拉窄到一半就被挡住。
     */
    minWidth: 880,
    minHeight: 560,
    title: "聆析",
    /**
     * 窗口图标。macOS Dock 由 bootstrap 里的 dock.setIcon 负责；
     * 这里给 Windows / Linux 任务栏，以及开发态窗口本身。
     * 文件必须是 PNG：Electron 的 icon 选项不吃 .icns。
     */
    icon: path.join(__dirname, "..", "build", "icon.png"),
    backgroundColor: "#ffffff",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 只用 ipcRenderer，不开 node；SDK 只在主进程侧
      sandbox: true,
    },
  });

  if (restoreFullScreen) {
    // 全屏状态单独恢复：setBounds 对全屏窗口无效
    win.once("ready-to-show", () => void win?.setFullScreen(true));
  } else if (restoreMaximized) {
    win.maximize();
  }

  /**
   * ⚠️ `--view=1` 必须**转成 URL query** 才能被渲染层看见。
   *
   * ## 这里原本是断的（2026-10-29 修）
   *
   * 渲染层 `App.tsx` 里有一段特判：
   *
   *     if (new URLSearchParams(window.location.search).has("view")) { ... }
   *
   * 意思是"`view=1` 启动时，点侧栏『新建任务』只切回对话页、不新建会话"
   * —— 滚动门禁靠它验证"切页回来保持位置"。
   *
   * 但门禁传的是**命令行参数** `--view=1`，而 `loadFile()` 不带 query，
   * 于是 `window.location.search` 永远是空串。那段特判从未生效过：
   * 门禁每点一次「新建任务」就真的开一个新会话，历史被清空，
   * `.conversation` 变成空态 —— 门禁报"切页回来最后一条不可见"，
   * 看上去像滚动坏了，其实是**它自己在反复新建会话**。
   *
   * 修法：主进程读一次 argv，命中时走 `loadURL(file://...?view=1)`。
   * 用 `loadURL` 而不是给 `loadFile` 加参数，是因为 `loadFile` 的
   * 第二参数是 options（不是 query），传错不会报错、只会静默无效 ——
   * 与这次踩的坑是同一类陷阱。
   */
  const viewMode = process.argv.some((a) => a === "--view=1" || a === "--view");
  const indexPath = path.join(__dirname, "../dist2/index.html");

  if (useDevServer) {
    void win.loadURL(`http://127.0.0.1:5173${viewMode ? "/?view=1" : ""}`);
  } else if (viewMode) {
    /**
     * file:// + query 合法，Chromium 会保留 `location.search`。
     * 路径里的空格/中文要编码，否则 Windows 下会解析失败。
     */
    void win.loadURL(`file://${encodeURI(indexPath)}?view=1`);
  } else {
    void win.loadFile(indexPath);
  }

  win.on("closed", () => {
    win = null;
    for (const extra of previewWindows) {
      if (!extra.isDestroyed()) extra.close();
    }
    previewWindows.clear();
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
    settingsWindow = null;
  });

  /**
   * 显式把窗口提到前台。
   *
   * 直接用二进制路径启动（`.../Electron .`）时 macOS 不会把进程当作
   * "用户点开的 app" 来激活，窗口虽然创建了却留在后台 —— 症状是
   * "进程在跑、但屏幕上什么都没有"。走 app.dock / focus 补上这一步。
   */
  win.once("ready-to-show", () => {
    if (process.platform === "darwin") app.dock?.show();
    /**
     * 记忆窗口位置后不再无条件强制居中 —— 否则用户记住的位置每次
     * 启动都被冲掉（正是"重开感觉不对"的另一半原因）。
     * resolveWindowState 已做离屏兜底（不在任何屏 → 居中），
     * 这里只处理"落在可见屏但越出工作区边缘"的裁剪，正常情况零操作。
     */
    clampWindowIntoWorkArea();
    win?.show();
    win?.focus();
    win?.moveTop();
    if (process.platform === "darwin") app.focus({ steal: true });
    logWindow("ready-to-show");
  });

  /**
   * 内嵌浏览器单例（ADR-0011）：首个窗口就绪后初始化，PiRuntime 的
   * cortex_browser_* 工具经 initSharedBrowserHost 的单例使用它。
   * CEREBRO_BROWSER_TOOLS=0 时跳过（工具面也不会注册）。
   */
  if (process.env.CEREBRO_BROWSER_TOOLS !== "0") {
    try {
      initSharedBrowserHost(win, path.join(app.getPath("userData"), "browser"));
    } catch (e) {
      console.warn(`[browser] 初始化失败，浏览器工具不可用：${(e as Error).message}`);
    }
  }

  /**
   * 窗口状态落盘诊断。
   *
   * "进程在跑但看不到窗口"这类问题没法靠猜：隐藏、最小化、在别的
   * Space、渲染进程崩了、窗口被 destroy —— 表征完全不同但用户感知一样。
   * 把 isVisible/getBounds/平台窗口计数写出来，才有得查。
   */
  win.on("show", () => logWindow("show"));
  win.on("hide", () => logWindow("hide"));
  win.on("minimize", () => logWindow("minimize"));
  win.on("closed", () => logWindow("closed"));
  /**
   * 渲染层诊断（2026-11-12 白屏排查）：窗口 show 了但用户看是白的，
   * 上一版诊断只到窗口生命周期就断了 —— 是「页面没加载」「加载了但
   * JS 崩了」还是「渲染进程死过」完全分不出来。三件事都落到同一份
   * 诊断日志（按 userData 派生的私有路径，见 appendFile）：
   *   · console-message —— renderer 的 console.error / 未捕获异常
   *   · did-fail-load   —— 页面/资源加载失败（含 file:// 缺文件）
   *   · render-process-gone —— 渲染进程死亡（已有，这里补齐 reason 细节）
   */
  win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    if (level < 2) return; // 只记 warn/error，info 太吵
    appendFile(`renderer-console[${level}] ${message} (${sourceId}:${line})\n`);
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url, isMain) => {
    if (!isMain) return; // 子资源失败单独看，主框架失败必须记
    appendFile(`did-fail-load code=${code} desc=${desc} url=${url}\n`);
  });
  /**
   * 窗口状态持久化：resize/move/maximize/unmaximize/fullscreen 各事件
   * 只标脏，真正写盘走 400ms debounce —— 拖窗口会连发上百个 move，
   * 同步 fs 每次都写会把拖动卡成幻灯片。
   * close 时同步补一次（flush），正常退出路径一定有最终状态。
   */
  // BrowserWindow.on 按事件名逐个重载，联合类型过不了类型检查 → 逐个注册
  win.on("resize", () => scheduleWindowStateSave());
  win.on("move", () => scheduleWindowStateSave());
  win.on("maximize", () => scheduleWindowStateSave());
  win.on("unmaximize", () => scheduleWindowStateSave());
  win.on("enter-full-screen", () => scheduleWindowStateSave());
  win.on("leave-full-screen", () => scheduleWindowStateSave());
  win.on("close", () => flushWindowStateSave());
  win.webContents.on("render-process-gone", (_e, d) => {
    appendFile(`render-process-gone reason=${d.reason} exitCode=${d.exitCode}\n`);
  });
}

/**
 * 追加写诊断日志（失败也不能影响启动）。
 *
 * 安全加固 L2：从固定的 `/tmp/cortex-window.log` 改为按 userData 派生的
 * 私有文件 —— 固定路径在多用户/多实例机器上会串写，且任何本地进程都能
 * 预判并注入伪造行。哈希让每个账户/实例有自己的日志，权限收紧到 0600。
 */
function appendFile(line: string): void {
  try {
    const key = crypto.createHash("sha256").update(app.getPath("userData")).digest("hex").slice(0, 12);
    const p = path.join(os.tmpdir(), `cortex-window-${key}.log`);
    fs.appendFileSync(p, `${new Date().toISOString()} ${line}`, { mode: 0o600 });
  } catch {
    /* 诊断不能反过来搞坏启动 */
  }
}

/**
 * 把窗口挪到一块用户正在用的屏幕上。
 *
 * setBounds 到主屏中心不够：主屏工作区原点如果是 0,0，但窗口被记住在
 * 36,38，而这块区域属于已经不在当前 Space 的显示器，macOS 仍会把窗口
 * 画在用户看不见的地方。这里选光标所在屏，没有光标就选主屏，并且
 * 窗口比工作区大时先缩小再居中。
 *
 * ⚠️ 2026-11-09 起不再在每次启动时无条件调用（会冲掉用户记住的位置）。
 * 启动路径改用 clampWindowIntoWorkArea：仅当窗口越出所在屏工作区时裁剪。
 * placeOnVisibleDisplay 保留给"显式要求居中"的调用方（诊断/恢复场景）。
 */
function placeOnVisibleDisplay(): void {
  const w = win;
  if (!w) return;
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor) ?? screen.getPrimaryDisplay();
  const area = display.workArea;
  const b = w.getBounds();
  const width = Math.min(b.width, area.width);
  const height = Math.min(b.height, area.height);
  w.setBounds({
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  });
  appendFile(
    `place cursor=${cursor.x},${cursor.y} display=${area.x},${area.y} ${area.width}x${area.height} ` +
      `window=${width}x${height}\n`,
  );
}

/* ─────────── 窗口状态持久化（WorkBuddy window-state.json 方案） ─────────── */

/** 上一次成功读写的状态。只作诊断对照，不再回灌 isFullScreen（粘住全屏的来源）。 */
let savedWindowState: StateFileShape | null = null;
let windowStateSaveTimer: NodeJS.Timeout | null = null;

function windowStateFilePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function extractPersistedStateShape(state: {
  bounds: WinBounds;
  isMaximized: boolean;
  isFullScreen: boolean;
}): StateFileShape {
  return {
    version: 2,
    bounds: state.bounds,
    isMaximized: state.isMaximized,
    isFullScreen: state.isFullScreen,
  };
}

function scheduleWindowStateSave(): void {
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(flushWindowStateSave, 400);
}

/** 同步写窗口状态。失败静默：状态文件不是关键数据，不挡任何路径。 */
function flushWindowStateSave(): void {
  if (windowStateSaveTimer) {
    clearTimeout(windowStateSaveTimer);
    windowStateSaveTimer = null;
  }
  const w = win;
  if (!w) return;
  try {
    const shape = extractWindowState(w);
    if (!shape) return;
    savedWindowState = shape;
    fs.mkdirSync(path.dirname(windowStateFilePath()), { recursive: true });
    fs.writeFileSync(windowStateFilePath(), JSON.stringify(shape));
  } catch {
    /* 尽力而为 */
  }
}

/**
 * 启动时把窗口夹回它所在屏的工作区（只裁越界，不居中）。
 * resolveWindowState 已保证 bounds 与某块屏相交；这里处理"相交但半个
 * 窗身在屏外"的边缘情况（例如拖到两块屏之间后拔掉一块）。
 */
function clampWindowIntoWorkArea(): void {
  const w = win;
  if (!w || w.isMaximized() || w.isFullScreen()) return;
  const b = w.getBounds();
  const display = screen.getDisplayMatching(b);
  const area = display.workArea;
  const nx = Math.max(area.x, Math.min(b.x, area.x + area.width - b.width));
  const ny = Math.max(area.y, Math.min(b.y, area.y + area.height - b.height));
  if (nx !== b.x || ny !== b.y) {
    w.setBounds({ x: nx, y: ny, width: b.width, height: b.height });
    appendFile(`clamp ${b.x},${b.y} -> ${nx},${ny}\n`);
  }
}

function logWindow(tag: string): void {
  const w = win;
  if (!w) {
    appendFile(`${tag} win=null\n`);
    return;
  }
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  try {
    bounds = w.getBounds();
  } catch {
    /* 窗口已销毁时 getBounds 会抛 */
  }
  appendFile(
    `${tag} visible=${w.isVisible()} minimized=${w.isMinimized()} ` +
      `destroyed=${w.isDestroyed()} bounds=${bounds.x},${bounds.y} ${bounds.width}x${bounds.height} ` +
      `allWindows=${BrowserWindow.getAllWindows().length}\n`,
  );
}

app.whenReady().then(async () => {
  /**
   * 窗口出现之前先补 PATH。
   *
   * bash 继承主进程环境。从 Dock 拉起时这份 PATH 找不到
   * ~/.local/bin 里的 pandoc，模型读 docx 时就会自己去找、去装。
   * 失败只记一行，不挡窗口。
   */
  try {
    const shellEnv = await loadLoginShellEnv();
    console.log(
      `[cerebro] shell-env ${shellEnv.source} path=${shellEnv.pathEntries}` +
        (shellEnv.error ? ` err=${shellEnv.error.slice(0, 180)}` : ""),
    );
  } catch (err) {
    console.warn(`[cerebro] shell-env failed ${(err as Error).message ?? err}`);
  }

  /**
   * ⚠️ 必须在 loadSettings 之前跑：否则读的还是新目录（空），
   * 迁移完也不会被重新读取，用户看到的仍是默认配置。
   */
  migrateLegacyUserData();

  /**
   * ─────────── 账户接管（ADR-0016 P1） ───────────
   *
   * 必须在 loadSettings **之前**跑：设置文件将按账户落到
   * `accounts/<id>/cerebro-settings.json`，先定下"是谁"才知道读哪个目录。
   *
   * 三种启动形态：
   *   · users.json 有 activeUserId  → 直接用，设置读账户目录（正常启动）
   *   · users.json 存在但未登录      → 锁屏页；设置读根目录（无账户分区）
   *   · users.json 不存在            → 首次启动 / 存量用户，等 UI 建号或认领
   *
   * 都不阻塞窗口创建：登录页本身要渲染，而 runtime 由 Renderer 触发
   * （`pi:start`），未登录时前端根本不会调它。
   */
  const accounts0 = loadUsers(app.getPath("userData"));

  /**
   * 企业租户部署不接管账户（ADR-0016 §2.6 的边界）。
   *
   * 判据：显式 `CEREBRO_PROFILE=enterprise`，或**非 local** 的
   * `CEREBRO_TENANT_ID`。企业部署的身份来自租户目录，本来就没有
   * "本机多个账户"这回事；让它也过账户门禁会同时制造两个落点。
   * 个人账户的落点标识恰好是 `local`，所以两者不会互相吞掉。
   */
  const tenantEnforced = resolveProfile({
    explicit: process.env.CEREBRO_PROFILE,
    envProfile: process.env.CEREBRO_PROFILE,
    envTenantId: process.env.CEREBRO_TENANT_ID,
  }) === "enterprise";
  if (tenantEnforced) {
    console.log(`[cerebro] 企业租户模式（${process.env.CEREBRO_TENANT_ID || "CEREBRO_PROFILE=enterprise"}）：跳过本机账户`);
  }

  /**
   * 无账户时的**无人值守降级**（仅自动化/无头场景）。
   *
   * 存量 e2e 与 CI 直接预置会话目录、起窗口就断言侧栏内容，它们不可能
   * 走登录 UI。`CEREBRO_AUTO_ACCOUNT=1` 让主进程在这种场景里就地补一个
   * 本机账户（密码是随机的，等于不可交互登录），从而保留"必须先有账户
   * 才有会话"这条不变量，而不是在这些环境里开一个"跳过登录"的后门 ——
   * 后门一旦存在，真实部署里就可能被误开。
   *
   * 不设这个变量的真实用户永远不会走到这里：他们看到的是认领/建号页。
   */
  if (!tenantEnforced && !activeUserOf(accounts0) && process.env.CEREBRO_AUTO_ACCOUNT === "1") {
    const seeded = process.env.CEREBRO_AUTO_ACCOUNT_NAME || "本机用户";
    const pwd = `auto-${crypto.randomBytes(18).toString("hex")}`;
    const need = needsClaim({
      userData: app.getPath("userData"),
      workspaceRoot: CEREBRO_WORKSPACE,
      settingsFileExists: fs.existsSync(path.join(app.getPath("userData"), "cerebro-settings.json")),
    });
    const made = need
      ? claimExistingData(app.getPath("userData"), { name: seeded, password: pwd })
      : /*
         * 非认领路径也固定落 `local`：自动化脚本预置的会话目录都在
         * `{ws}/local/` 下（那是 personal 的既定落点）。若这里按名字生成
         * 目录名，脚本就会看到空列表 —— 那是测试夹具与落点约定脱节，
         * 不是产品行为。真实用户走 UI 建号时仍按名字生成目录。
         */
        createUser(app.getPath("userData"), { name: seeded, password: pwd, workspaceKeyOverride: "local" });
    if (made.ok) {
      console.log(`[cerebro] CEREBRO_AUTO_ACCOUNT：已自动${need ? "认领" : "创建"}账户 ${made.account.workspaceKey}`);
    }
  }

  const accountsReady = loadUsers(app.getPath("userData"));
  /* 企业租户模式：identity 由环境变量的租户决定，账户不参与 */
  applyAccountToIdentity(tenantEnforced ? null : activeUserOf(accountsReady));
  if (tenantEnforced) identity.tenantId = process.env.CEREBRO_TENANT_ID || "";
  console.log(
    `[cerebro] 账户：${activeAccount ? `${activeAccount.name}(${activeAccount.workspaceKey})` : "未登录"}` +
      ` · users=${accountsReady.users.length} · 设置目录=${settingsDir()}`,
  );

  /* ─────────── 设置持久化 ─────────── */
  settings = readSettings();

  /* ─────────── 定时任务 ───────────
   * 触发 = 确保目标会话的 runtime 在跑（同 pi:start 的重建语义）→
   * runtime.prompt(条目 prompt)。渲染层换会话靠事件流跟随，无需专门通知。
   */
  const scheduleStore = new ScheduleStore(
    path.join(app.getPath("userData"), "schedules.json"),
    async (entry: ScheduleEntry) => {
      // 目标会话 ≠ 当前会话时，走与 pi:start 相同的重建路径
      // ADR-0017：identity 从代理构造参数回显（conversationKey = [projectId::]conversationId）
      const ck = runtime?.conversationKey() ?? "";
      const identityOk = ck === entry.conversationId || ck.endsWith(`::${entry.conversationId}`);
      if (!runtime || !identityOk) {
        const r = await handlePiStart(null, { tenantId: entry.tenantId, conversationId: entry.conversationId });
        if (!r.ok) throw new Error(r.error ?? "start failed");
        /*
         * ADR-0017 后 pi:start 不再返回 viewedOnly（进程隔离，永远能建）。
         * 保留兜底：万一命中（异常路径），硬抛错让调度器记成失败，
         * 绝不把消息打进别的会话。
         */
        if ("viewedOnly" in r && r.viewedOnly) {
          throw new Error("另一条会话还在执行，定时任务已跳过本轮（未发送）");
        }
      }
      await callRuntime(runtime!, "prompt", entry.prompt);
      return "已发送";
    },
  );
  scheduleStore.start();

  /* ── 目标模式观察式续跑记录（observe-only）──
   * 只追加审计条目，绝不触发重发。真实续跑要有误判数据后才讨论。 */
  const goalObserveStore = new GoalObserveStore(
    path.join(app.getPath("userData"), "goal-observe.jsonl"),
  );
  ipcMain.handle("cerebro:goal-observe:append", (_e, entry) =>
    goalObserveStore.append(entry ?? {}),
  );
  ipcMain.handle("cerebro:goal-observe:list", (_e, limit?: number) =>
    goalObserveStore.list(Number(limit) || 50),
  );

  ipcMain.handle("schedules:list", () => scheduleStore.list());
  ipcMain.handle(
    "schedules:add",
    (_e, input: { name: string; prompt: string; tenantId: string; conversationId: string; trigger: ScheduleEntry["trigger"] }) => {
      try {
        const entry = scheduleStore.add({
          name: String(input.name ?? "").slice(0, 100) || "未命名任务",
          prompt: String(input.prompt ?? "").slice(0, 32_000),
          tenantId: String(input.tenantId ?? ""),
          conversationId: String(input.conversationId ?? ""),
          trigger: input.trigger,
        });
        return { ok: true as const, entry };
      } catch (e) {
        return { ok: false as const, error: (e as Error).message };
      }
    },
  );
  ipcMain.handle("schedules:remove", (_e, id: string) => ({ ok: scheduleStore.remove(String(id)) }));
  ipcMain.handle("schedules:set-enabled", (_e, payload: { id: string; enabled: boolean }) => ({
    ok: scheduleStore.setEnabled(String(payload.id), Boolean(payload.enabled)),
  }));
  /* ─────────── 审计报告导出（ADR-0013 P0，开关默认关） ─────────── */
  ipcMain.handle("cerebro:pick-dir", async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? "" : r.filePaths[0] ?? "";
  });
  ipcMain.handle("cerebro:proof:export", async (_e, conversationId?: string) => {
    try {
      const cfg = settings.proofExport;
      if (!cfg?.enabled || !cfg.dir.trim()) {
        return { ok: false as const, error: "审计报告未开启（设置 → 安全中心）" };
      }
      /**
       * 导出**当前 runtime 会话**的审计报告。
       * 注意 conversationId 与 snapshot.session.id 不同源（SDK session id
       * 是另一套），按 id 匹配会永远 miss —— 这里只认 runtime 的当前会话。
       */
      const conv = runtime?.currentConversationId() ?? "";
      const ws = runtime?.workspace;
      if (!runtime || !conv || !ws) {
        return { ok: false as const, error: "会话不存在或未就绪" };
      }
      const r = compileProofReport({
        tenantId: settings.tenantId,
        conversationId: conv,
        workspace: ws,
        outDir: cfg.dir,
      });
      if (r.ok) {
        shell.showItemInFolder(r.reportPath!);
      }
      return r;
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /* ─────────── 专家巡检（发现本机未导入的专家） ─────────── */
  ipcMain.handle("cerebro:experts:scan", () => {
    const known = new Set((settings.agents ?? []).map((a) => a.name));
    return scanLocalExperts(known);
  });
  ipcMain.handle("cerebro:experts:import", async (_e, dir: string) => {
    try {
      const root = path.join(os.homedir(), ".qclaw", "agents");
      const abs = path.join(root, path.basename(String(dir)));
      /* basename 拼接后必须还在 root 下（防 ../ 逃逸） */
      if (!abs.startsWith(root)) return { ok: false as const, error: "非法目录" };
      if (!fs.existsSync(abs)) return { ok: false as const, error: "目录不存在" };
      const material = expertPersonaMaterial(abs);
      if (!material.name) return { ok: false as const, error: "没有可用画像" };
      const id = `ext-${path.basename(abs).toLowerCase().replace(/[^a-z0-9_-]/g, "")}-${Date.now().toString(36)}`;
      const preset = {
        id,
        name: material.name,
        desc: material.desc || "由本机既有专家导入",
        tools: [...(settings.agents.find((a) => a.id === "coding")?.tools ?? ["read", "write", "edit", "ls", "grep", "find"])],
        trust: "partial" as const,
        persona: material.persona,
        builtIn: false,
        tone: "violet" as const,
        domains: [] as string[],
      };
      settings = writeSettings({ ...settings, agents: [...settings.agents, preset] });
      if (runtime) await runtime.call("setMemoryBudget", settings.memoryBudgetBytes ?? 24 * 1024);
      return { ok: true as const, preset };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  ipcMain.handle("schedules:run-now", async (_e, id: string) => {
    try {
      return await scheduleStore.runNow(String(id));
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });
  ipcMain.handle("schedules:history", (_e, limit?: number) => scheduleStore.history(Number(limit) || 50));
  ipcMain.handle("schedules:next-run", (_e, id: string) => {
    const e = scheduleStore.list().find((x) => x.id === id);
    return e ? scheduleStore.nextRunAt(e) : null;
  });
  /**
   * 环境身份仍可覆盖，但界面上的选择优先（用户改过就以用户为准）。
   *
   * ⚠️ 账户在场时**不许**用 settings.tenantId 覆盖：那会让会话落点
   * 从 `accounts/<id>/` 对不上 `{ws}/<workspaceKey>/`（ADR-0016 §2.1）。
   * 账户是唯一权威源，settings.tenantId 降级为兼容字段。
   */
  if (!activeAccount && settings.tenantId) identity.tenantId = settings.tenantId;
  if (settings.conversationId) identity.conversationId = settings.conversationId;
  const requested = conversationFromArgv(process.argv);
  if (requested) identity.conversationId = requested;

  /* ─────────── 基础 IPC ─────────── */
  ipcMain.handle("app:version", () => app.getVersion());

  /** 关于页的真实环境数据（不是写死的版本号）。 */
  ipcMain.handle("app:env", () => ({
    appVersion: app.getVersion(),
    electron: process.versions.electron ?? "",
    node: process.versions.node ?? "",
    chrome: process.versions.chrome ?? "",
    platform: `${process.platform}/${process.arch}`,
    userData: app.getPath("userData"),
  }));

  ipcMain.handle("dialog:choose-directory", async (_e, opts?: { title?: string }) => {
    /**
     * 必须挂到当前窗口上。
     *
     * 不传 window 时 Electron 会把对话框挂到一个独立的原生窗口上，
     * 而本应用启动时关了 Chromium 沙箱（见 start.sh）——实测这个独立
     * 对话框在该环境下不出现，调用方只看到"点了没反应"。挂到已有窗口
     * 上是模态的，必现。
     */
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const r = await dialog.showOpenDialog(win, {
      title: opts?.title || "选择文件夹",
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "选择此文件夹",
    });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });

  /**
   * 用系统默认程序打开路径。
   *
   * 安全修复（首次安全审计 M4）：此前把渲染层传入的任意字符串直接交给
   * shell.openPath —— 一个被 XSS 攻陷的 Renderer 可以打开 `file://` 页面、
   * `.app` / `.command` 等可执行项，或任意系统路径。
   *
   * 现在限制到可信范围：会话工作区内、userData 内、或本会话已登记过的外部文件
   * （与 readFile/preview-bytes 同口径）。URL 只允许 http(s)，且交给 shell.openExternal
   * 走系统浏览器，绝不 openPath 一个任意 scheme。
   */
  ipcMain.handle("shell:open-path", async (_e, target: string) => {
    const raw = String(target ?? "").trim();
    if (!raw) return;
    /* http(s) 链接走系统浏览器；其它 scheme（file:/javascript:/data: 等）一律拒绝 */
    if (/^https?:\/\//i.test(raw)) {
      await shell.openExternal(raw);
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return; // 任何其它带 scheme 的输入都拒绝
    const abs = path.resolve(raw);
    const workspace = runtime?.workspace ? path.resolve(runtime.workspace) : "";
    const userData = path.resolve(app.getPath("userData"));
    const inside = (root: string) => Boolean(root) && (abs === root || abs.startsWith(root + path.sep));
    let allowed = inside(workspace) || inside(userData);
    if (!allowed && runtime) {
      /* 本会话打开过/项目关联的外部文件：与预览同一判据 */
      const gate = await runtime.call<{ ok: boolean; error?: string }>("readFile", abs);
      allowed = gate.ok || (gate.error ?? "").includes("二进制");
    }
    if (!allowed) return; // 静默拒绝，与旧版 void 行为一致，不给 Renderer 额外探测面
    await shell.openPath(abs);
  });

  /** 在访达中选中这个文件。目录则直接打开。 */
  ipcMain.handle("shell:reveal-path", async (_e, target: string) => {
    const abs = path.resolve(String(target ?? ""));
    if (!abs || abs === path.parse(abs).root) return;
    try {
      const stat = await fs.promises.stat(abs);
      if (stat.isDirectory()) {
        await shell.openPath(abs);
        return;
      }
    } catch {
      /* 文件已不在，仍尝试定位，让系统给出找不到的反馈 */
    }
    shell.showItemInFolder(abs);
  });

  /**
   * 读文件文本（右侧文件查看器用）。
   * 绝对路径必须在某条允许的工作区内（与 runtime.workspace 同源校验），
   * 大小上限 512KB —— 超限拒绝并提示用编辑器打开。
   */
  /**
   * 右侧栏「查看变更」。
   *
   * 直接问 git，不读上一轮缓存：用户点开时要看到现在的工作区，
   * 不是上一轮结束时的快照。非 git 目录返回 null，界面说明原因。
   */
  ipcMain.handle("cerebro:workspace-changes", async () => {
    const workspace = runtime?.workspace;
    if (!workspace) return { ok: false as const, error: "还没有工作区" };
    const snap = await captureWorkspaceChanges(workspace);
    return { ok: true as const, workspace, changes: snap };
  });

  /**
   * 右侧栏「在新窗口打开」。
   *
   * 只开文件预览，不复制会话、审批和运行时。主窗口仍是唯一对话窗。
   * 相对路径按当前工作区解析；工作区外的文件不在新窗口里读。
   */
  ipcMain.handle("cerebro:open-preview-window", async (_e, target: string) => {
    const workspace = runtime?.workspace;
    if (!workspace) return { ok: false as const, error: "还没有工作区，无法在新窗口打开" };
    const raw = String(target ?? "").trim();
    if (!raw) return { ok: false as const, error: "没有要打开的文件" };
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
    if (!abs.startsWith(path.resolve(workspace) + path.sep) && abs !== path.resolve(workspace)) {
      return { ok: false as const, error: "这个文件不在当前工作区" };
    }
    const extra = new BrowserWindow({
      width: 920,
      height: 720,
      minWidth: 640,
      minHeight: 420,
      title: path.basename(abs),
      backgroundColor: "#ffffff",
      parent: win ?? undefined,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    previewWindows.add(extra);
    extra.on("closed", () => previewWindows.delete(extra));
    const query = `previewFile=${encodeURIComponent(abs)}`;
    await extra.loadURL(previewWindowUrl(query));
    return { ok: true as const, path: abs };
  });

  /**
   * 审批卡「查看拦截规则」。
   *
   * 独立小窗，不把当前对话整页换成设置。点来源再让主窗口滚到那一行。
   */
  ipcMain.handle("cerebro:open-rule-origin", async (_e, raw: {
    title?: string; action?: string; source?: string; anchor?: string; spec?: string; scope?: string;
  }) => {
    const title = String(raw?.title ?? "").trim();
    const action = raw?.action === "allow" || raw?.action === "deny" ? raw.action : "ask";
    const source = String(raw?.source ?? "").trim();
    const anchor = String(raw?.anchor ?? "security-center").trim() || "security-center";
    if (!title || !source) return { ok: false as const, error: "缺少规则来源" };
    const q = new URLSearchParams({
      ruleOrigin: "1",
      ruleTitle: title.slice(0, 240),
      ruleAction: action,
      ruleSource: source.slice(0, 240),
      ruleAnchor: anchor.slice(0, 80),
    });
    if (raw?.spec) q.set("ruleSpec", String(raw.spec).slice(0, 240));
    if (raw?.scope) q.set("ruleScope", String(raw.scope).slice(0, 40));
    const extra = new BrowserWindow({
      width: 420,
      height: 280,
      minWidth: 360,
      minHeight: 220,
      title: "拦截规则",
      backgroundColor: "#ffffff",
      parent: win ?? undefined,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    previewWindows.add(extra);
    extra.on("closed", () => previewWindows.delete(extra));
    await extra.loadURL(previewWindowUrl(q.toString()));
    extra.show();
    return { ok: true as const };
  });

  /**
   * 设置是独立窗口，对齐 WorkBuddy：点设置不换掉当前对话。
   *
   * 单例。再点只聚焦并切分区。主窗口关掉时这个窗一起关。
   * 设置窗不跑 pi:start —— 它只读主进程里已经活着的设置和快照。
   */
  const SETTINGS_TABS = new Set([
    "个人主页", "通用", "外观", "快捷键", "记忆与进化", "模型", "数据管理", "安全中心", "插件", "应用管理",
  ]);
  const openSettingsWindow = async (raw?: { tab?: string; anchor?: string }) => {
    const tab = SETTINGS_TABS.has(String(raw?.tab ?? "")) ? String(raw?.tab) : "个人主页";
    const anchor = String(raw?.anchor ?? "").slice(0, 80);
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("cerebro:settings-navigate", { tab, anchor });
      if (settingsWindow.isMinimized()) settingsWindow.restore();
      settingsWindow.show();
      settingsWindow.focus();
      return { ok: true as const, reused: true };
    }
    const extra = new BrowserWindow({
      width: 900,
      height: 680,
      minWidth: 800,
      minHeight: 640,
      title: "设置",
      backgroundColor: "#ffffff",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    settingsWindow = extra;
    extra.on("closed", () => {
      if (settingsWindow === extra) settingsWindow = null;
    });
    const q = new URLSearchParams({ settings: "1", tab });
    if (anchor) q.set("anchor", anchor);
    await extra.loadURL(previewWindowUrl(q.toString()));
    extra.show();
    return { ok: true as const, reused: false };
  };
  ipcMain.handle("cerebro:open-settings-window", async (_e, raw?: { tab?: string; anchor?: string }) => {
    try {
      return await openSettingsWindow(raw);
    } catch (e) {
      return { ok: false as const, error: (e as Error).message || "设置窗口打不开" };
    }
  });

  /**
   * 主题和字号写在各自窗口的 localStorage，但同一 origin 的窗口共享这份存储。
   * 设置窗改完后通知主窗口重读，不必等下次启动。
   */
  ipcMain.on("cerebro:appearance", (e, detail: { kind?: string; mode?: string; level?: number }) => {
    const payload = {
      kind: detail?.kind === "font" ? "font" as const : "theme" as const,
      mode: typeof detail?.mode === "string" ? detail.mode : undefined,
      level: typeof detail?.level === "number" ? detail.level : undefined,
    };
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents === e.sender) continue;
      w.webContents.send("cerebro:appearance", payload);
    }
  });

  ipcMain.handle("cerebro:focus-rule-origin", async (e, target: { anchor?: string; title?: string }) => {
    const anchor = String(target?.anchor ?? "security-center");
    const sender = BrowserWindow.fromWebContents(e.sender);
    /*
     * 规则来源不再把主窗口换成设置页。设置是独立窗口，
     * 点「来源」打开（或聚焦）设置窗并滚到那一行。主对话留在原地。
     */
    await openSettingsWindow({ tab: "安全中心", anchor });
    if (sender && sender !== settingsWindow && sender !== win && !sender.isDestroyed()) sender.close();
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:file-read", async (_e, target: string, opts?: { userPick?: boolean }) => {
    try {
      const workspace = runtime?.workspace;
      const raw = String(target ?? "");
      const abs = path.isAbsolute(raw)
        ? path.resolve(raw)
        : workspace
          ? path.resolve(workspace, raw)
          : "";
      if (!abs) return { ok: false as const, error: "no workspace" };
      /**
       * 侧栏里用户自己点开的本机文件，只读预览不再要求落在会话目录。
       * 写操作仍走原来的审批，这里不放行保存。
       */
      if (opts?.userPick && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        if (canPagePreview(abs)) return { ok: false as const, error: "binary file (cannot preview)" };
        const stat = fs.statSync(abs);
        if (stat.size > 512 * 1024) {
          return { ok: false as const, error: `file too large (${Math.round(stat.size / 1024)}KB > 512KB)` };
        }
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) return { ok: false as const, error: "binary file (cannot preview)" };
        const text = buf.toString("utf8");
        return { ok: true as const, text, lines: text.split("\n").length, path: abs };
      }
      if (!workspace) return { ok: false as const, error: "no workspace" };
      const root = path.resolve(workspace);
      if (abs !== root && !abs.startsWith(root + path.sep)) {
        /**
         * 对话里打开过的桌面文件不在会话目录里。
         * 只读预览走 runtime.readFile：它只放行本会话打开过或项目关联的目录。
         */
        const external = runtime
          ? await runtime.call<{ ok: true; path: string; content: string } | { ok: false; error: string }>("readFile", abs)
          : null;
        if (external?.ok) {
          return {
            ok: true as const,
            text: external.content,
            lines: external.content.split("\n").length,
            path: external.path,
          };
        }
        return { ok: false as const, error: "path outside workspace" };
      }
      const stat = await fs.promises.stat(abs);
      if (!stat.isFile()) return { ok: false as const, error: "not a file" };
      if (canPagePreview(abs)) {
        return { ok: false as const, error: "binary file (cannot preview)" };
      }
      if (stat.size > 512 * 1024) {
        return { ok: false as const, error: `file too large (${Math.round(stat.size / 1024)}KB > 512KB)` };
      }
      const buf = await fs.promises.readFile(abs);
      // 二进制检测：出现 NUL 字节基本可断定非文本（png/so/lock 等一律拒绝）
      if (buf.includes(0)) return { ok: false as const, error: "binary file (cannot preview)" };
      const text = buf.toString("utf8");
      return { ok: true as const, text, lines: text.split("\n").length, path: abs };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * PDF / Office 的栏内分页预览。
   *
   * 先复用 file-read 的范围：会话目录，或这次对话打开过的关联目录。
   * 范围不对就不转换。转换本身可能要几十秒，失败只回原因。
   */
  ipcMain.handle("cerebro:doc-preview", async (event, target: string, opts?: { userPick?: boolean; requestId?: string }) => {
    /** 每 1 秒把转换阶段/耗时推回发起请求的渲染窗口；请求号避免切文件后串台。 */
    const requestId = opts?.requestId ?? "";
    const pushProgress: DocPreviewProgressFn = (p: DocPreviewProgress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send("cerebro:doc-preview-progress", { ...p, requestId });
      }
    };
    const read = await (async () => {
      const workspace = runtime?.workspace;
      const raw = String(target ?? "");
      const abs = path.isAbsolute(raw)
        ? path.resolve(raw)
        : workspace
          ? path.resolve(workspace, raw)
          : "";
      if (!abs) return { ok: false as const, error: "no workspace" };
      if (opts?.userPick && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { ok: true as const, path: abs };
      }
      if (!workspace) return { ok: false as const, error: "no workspace" };
      const root = path.resolve(workspace);
      const inside = abs === root || abs.startsWith(root + path.sep);
      if (!inside) {
        const external = runtime
          ? await runtime.call<{ ok: true; path: string } | { ok: false; error: string }>("readFile", abs)
          : null;
        /**
         * 二进制被拒，说明路径守卫已经放行，只是读不了正文。
         * 分页预览要的就是这类文件，不能把「是二进制」当成「不在工作区」。
         */
        if (external?.ok) return { ok: true as const, path: external.path };
        if ((external?.error ?? "").includes("二进制")) return { ok: true as const, path: abs };
        return { ok: false as const, error: "path outside workspace" };
      }
      if (!fs.existsSync(abs)) return { ok: false as const, error: "ENOENT" };
      return { ok: true as const, path: abs };
    })();
    if (!read.ok) return read;
    try {
      return await renderPagePreview(read.path, pushProgress);
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 栏内预览读字节。
   *
   * 渲染进程开了 sandbox，file:// 只能读应用目录。分页图在用户缓存里，
   * 图片和音视频在工作区里，直接塞进 img/iframe 会被拦成空白。
   * 这里由主进程读，范围只放行这次预览真正要画的位置。
   */
  ipcMain.handle("cerebro:preview-bytes", async (_e, target: string) => {
    const raw = String(target ?? "");
    if (!path.isAbsolute(raw)) return { ok: false as const, error: "not a preview file" };
    const abs = path.resolve(raw);
    const cacheRoot = path.resolve(path.join(os.homedir(), ".cache", "cortex-preview"));
    const inCache = abs === cacheRoot || abs.startsWith(cacheRoot + path.sep);
    const workspace = runtime?.workspace ? path.resolve(runtime.workspace) : "";
    const inWorkspace = Boolean(workspace) && (abs === workspace || abs.startsWith(workspace + path.sep));
    /**
     * 安全修复（首次安全审计 M3）：工作区外的文件**不能**凭"本机存在"就放行。
     *
     * 此前 `userOpened = 存在 && 是普通文件`，等于把整个磁盘都交给渲染层读 ——
     * 只要 Renderer 被 XSS 攻陷，就能读 `~/.ssh/id_rsa`、`~/.aws/credentials`
     * 再经 IPC 回传。但这些文件并没有"本会话打开过"，不是合法预览目标。
     *
     * 现在改成与 `file-read` / `doc-preview` 同一口径：外部文件必须先经
     * runtime.readFile 的路径守卫（previewLinkedFile = 本会话打开过或项目关联的目录）
     * 放行。readFile 读的是文本，二进制会被拒 —— 沿用 doc-preview 的判据：
     * 错误里出现"二进制"说明路径守卫已放行，只是正文读不了，分页/字节预览正要这类文件。
     */
    let linkedOutside = false;
    if (!inCache && !inWorkspace) {
      if (!runtime) return { ok: false as const, error: "path outside preview scope" };
      const gate = await runtime.call<{ ok: boolean; error?: string }>("readFile", abs);
      linkedOutside = gate.ok || (gate.error ?? "").includes("二进制");
      if (!linkedOutside) return { ok: false as const, error: "path outside preview scope" };
    }
    try {
      const stat = await fs.promises.stat(abs);
      if (!stat.isFile()) return { ok: false as const, error: "not a file" };
      if (stat.size > 40 * 1024 * 1024) return { ok: false as const, error: "preview too large" };
      const data = await fs.promises.readFile(abs);
      const ext = path.extname(abs).slice(1).toLowerCase();
      const mime = ext === "png" ? "image/png"
        : ext === "jpg" || ext === "jpeg" ? "image/jpeg"
        : ext === "gif" ? "image/gif"
        : ext === "webp" ? "image/webp"
        : ext === "svg" ? "image/svg+xml"
        : ext === "pdf" ? "application/pdf"
        : ext === "html" || ext === "htm" ? "text/html;charset=utf-8"
        : ext === "mp4" ? "video/mp4"
        : ext === "webm" ? "video/webm"
        : ext === "mov" ? "video/quicktime"
        : ext === "mp3" ? "audio/mpeg"
        : ext === "wav" ? "audio/wav"
        : "application/octet-stream";
      return { ok: true as const, data, mime };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 侧栏在线编辑保存。范围判定全在 runtime.saveFile 里（与会话目录/关联目录同口径），
   * 主进程这层只做转发和错误翻译，不另写第二套路径规则。
   */
  ipcMain.handle(
    "cerebro:file-save",
    async (_e, payload: { path: string; content: string; expectedText?: string }) => {
      if (!runtime) return { ok: false as const, error: "运行时未启动" };
      try {
        const r = await runtime.call<
          { ok: true; path: string; bytes: number } | { ok: false; error: string }
        >("saveFile", String(payload?.path ?? ""), String(payload?.content ?? ""), {
          ...(payload?.expectedText !== undefined ? { expectedText: String(payload.expectedText) } : {}),
        });
        return r;
      } catch (e) {
        return { ok: false as const, error: (e as Error).message };
      }
    },
  );

  /* ─────────── Cerebro / Pi Runtime ─────────── */

  /**
   * 目标模式验证命令（宿主代跑）。
   *
   * 为什么走主进程而不是渲染层 spawn：Renderer 没有 Node 能力（隔离假设），
   * 且退出码作为判定证据必须出自可信执行者——渲染层进程和模型同侧，
   * 它"代跑"出来的退出码没有证据资格。
   */
  ipcMain.handle("cerebro:goal-check", async (_e, command: string) => {
    return runGoalCheck(String(command ?? ""), runtime?.workspace ?? null);
  });

  ipcMain.handle("cerebro:identity", () => identity);

  /* ─────────── 账户（ADR-0016 P1） ───────────
   *
   * 全部走 `core/accounts.ts` 的纯函数，这里只负责：取 userData、切换后
   * 让 `identity` / `settings` / runtime 跟着换、把错误翻成人话。
   *
   * ## 为什么切换账户要拆全部 runtime
   *
   * 停放中的实例仍持有旧账户的会话目录、记忆快照与审批卡。留着它们，
   * 切到 B 之后 A 的会话还能被 `takeParked` 接回来 —— 那就是串号。
   * 所以切换一律 dispose 全部实例，让 B 从零重建。
   */
  const accountsState = () => loadUsers(app.getPath("userData"));

  /**
   * 账户变更后的统一收尾：同步 identity、换设置目录、清 runtime。
   *
   * `resetRuntime` 为 false 时不拆实例（只用于"改名字"这种不影响隔离的操作）。
   */
  const afterAccountChange = (account: Account | null, opts?: { resetRuntime?: boolean }) => {
    applyAccountToIdentity(account);
    settings = readSettings();
    if (opts?.resetRuntime !== false) {
      /* ADR-0018：换账户要换工作区，旧宿主里的会话不能留。 */
      parked.clear();
      pinnedSessionKeys.clear();
      sessionHosts.clear();
      runtime = null;
      killSharedHost();
      linkPeers();
      /* 会话 id 也重置：否则 B 会拿着 A 的会话 id 去 start，落到 B 的目录里 */
      identity.conversationId = `task-${Date.now()}`;
      settings = writeSettings({ ...settings, conversationId: identity.conversationId });
      appliedGatewaySignature = gatewaySignature(settings.gateway ?? null);
    }
    console.log(
      `[cerebro] 账户切换 → ${account ? `${account.name}(${account.workspaceKey})` : "未登录"}` +
        ` · 设置目录=${settingsDir()}`,
    );
  };

  /** 账户页要的摘要：有没有账户、要不要认领、上次是谁。**不含哈希与 salt**。 */
  ipcMain.handle("cerebro:account:state", () => {
    const f = accountsState();
    return {
      users: f.users.map((u) => ({
        id: u.id,
        name: u.name,
        workspaceKey: u.workspaceKey,
        cloud: u.cloud,
        createdAt: u.createdAt,
      })),
      activeUserId: f.activeUserId,
      lastUserId: f.lastUserId,
      needsClaim: needsClaim({
        userData: app.getPath("userData"),
        workspaceRoot: CEREBRO_WORKSPACE,
        settingsFileExists: fs.existsSync(path.join(app.getPath("userData"), "cerebro-settings.json")),
      }),
      /**
       * 企业租户模式：账户体系不参与（见启动段 tenantEnforced 注释）。
       * 渲染层据此**直接放行**，否则企业部署会被登录门挡在门外。
       */
      tenantMode: tenantEnforced,
      tenantId: tenantEnforced ? (process.env.CEREBRO_TENANT_ID || "enterprise") : "",
      migratedFrom: f.migratedFrom ?? "",
      workspaceRoot: CEREBRO_WORKSPACE,
    };
  });

  /** 建账户（首次启动）。建完直接登录。 */
  ipcMain.handle("cerebro:account:create", (_e, input: { name: string; password: string }) => {
    const r = createUser(app.getPath("userData"), { name: String(input?.name ?? ""), password: String(input?.password ?? "") });
    if (!r.ok) return r;
    afterAccountChange(r.account);
    return { ok: true as const, account: { id: r.account.id, name: r.account.name, workspaceKey: r.account.workspaceKey } };
  });

  /** 认领存量数据（老用户升级）：workspaceKey 固定 local，复用现有会话目录。 */
  ipcMain.handle("cerebro:account:claim", (_e, input: { name: string; password: string }) => {
    const r = claimExistingData(app.getPath("userData"), {
      name: String(input?.name ?? ""),
      password: String(input?.password ?? ""),
    });
    if (!r.ok) return r;
    afterAccountChange(r.account);
    return { ok: true as const, account: { id: r.account.id, name: r.account.name, workspaceKey: r.account.workspaceKey } };
  });

  /** 登录（锁屏页）。 */
  ipcMain.handle("cerebro:account:login", (_e, input: { id: string; password: string }) => {
    const r = loginUser(app.getPath("userData"), String(input?.id ?? ""), String(input?.password ?? ""));
    if (!r.ok) return r;
    const acc = activeUserOf(r.file);
    afterAccountChange(acc);
    return { ok: true as const, account: acc ? { id: acc.id, name: acc.name, workspaceKey: acc.workspaceKey } : null };
  });

  /** 登出（锁屏，不删数据）。 */
  ipcMain.handle("cerebro:account:logout", () => {
    logoutUser(app.getPath("userData"));
    afterAccountChange(null);
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:account:rename", (_e, input: { id: string; name: string }) => {
    const r = renameUser(app.getPath("userData"), String(input?.id ?? ""), String(input?.name ?? ""));
    if (!r.ok) return r;
    /* 改名不动 workspaceKey，因此不需要拆 runtime */
    if (activeAccount?.id === input?.id) afterAccountChange(activeUserOf(r.file), { resetRuntime: false });
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:account:change-password", (_e, input: { id: string; oldPassword: string; newPassword: string }) => {
    const r = changePassword(
      app.getPath("userData"),
      String(input?.id ?? ""),
      String(input?.oldPassword ?? ""),
      String(input?.newPassword ?? ""),
    );
    return r.ok ? { ok: true as const } : r;
  });

  ipcMain.handle("cerebro:account:delete", (_e, id: string) => {
    const r = deleteUser(app.getPath("userData"), String(id ?? ""));
    if (!r.ok) return r;
    if (activeAccount?.id === id) afterAccountChange(null);
    return { ok: true as const };
  });

  /**
   * 密码强度检查 —— 前端即时提示用。
   *
   * 放在主进程而不是前端自己写一份：两处规则必然会漂移，而漂移的症状是
   * "前端说可以、后端拒绝"或更糟的"前端拦了但后端放行"。
   */
  ipcMain.handle("cerebro:account:check-password", (_e, password: string) => ({
    error: checkPasswordPolicy(String(password ?? "")),
  }));

  ipcMain.handle("cerebro:settings", () => settings);

  /** 保存设置。UI 开关（侧栏/面板/紧凑）与智能体预设都落这里。 */
  ipcMain.handle("cerebro:settings:save", async (e, patch: Partial<Settings>) => {
    if (!isAppWindowSender(e)) return DEFAULT_SETTINGS;
    const prevSessionModels = settings.conversationModels ?? {};
    settings = writeSettings({ ...settings, ...patch });
    /* 账户在场时租户落点由账户决定，settings.tenantId 不得反写（ADR-0016 §2.1） */
    if (!activeAccount && patch.tenantId) identity.tenantId = patch.tenantId;
    if (patch.conversationId) identity.conversationId = patch.conversationId;
    // 安全中心配置热更：保存即生效，不等重启（与 setTrust 同一条理）。
    // 必须推**全部**存活 runtime（含停放）——并行写隔离这类开关只热更
    // 当前会话的话，B 会话仍按旧配置放行，开关就形同虚设。
    if (patch.security) {
      const secCfg = settings.security ?? patch.security;
      for (const id of allConversationIds()) {
        const rt = runtimeForConversation(id);
        if (rt?.alive?.()) void rt.call("setSecurityConfig", secCfg).catch(() => { /* 停放/垂死的宿主跳过 */ });
      }
    }
    // 授权范围热更：改完范围/绑定即生效，不等重启（预算计数随之清零）
    if (patch.engagement !== undefined && runtime) await runtime.call("setEngagement", settings.engagement);
    // 技能飞轮热更（ADR-0013 P1）：开关/预算保存即生效，不等重启
    if (patch.skillFlywheel && runtime) await runtime.call("setSkillFlywheel", patch.skillFlywheel);
    if (typeof patch.workGraphEnabled === "boolean" && runtime) {
      await runtime.call("setWorkGraphEnabled", patch.workGraphEnabled);
    }
    if ((Array.isArray(patch.fallbackChain) || patch.routeGroups !== undefined
      || patch.activeRouteGroupId !== undefined) && runtime) {
      const projection = resolveRouteProjection(settings);
      await runtime.call("setFallbackChain", projection.chain, projection.strategy);
    }
    /*
     * 设置窗和主窗口各有一份渲染层镜像。写盘之后通知所有窗口重读，
     * 否则主窗口侧栏开关、模型徽标会停在打开设置之前的值。
     */
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send("cerebro:settings-saved");
    }
    if (patch.conversationModels !== undefined) {
      /*
       * 会话级模型变了：钉住的 provider / pinnedModel 换不了，旧 runtime 必须拆。
       * 当前会话由 UI 紧接着调 start() 重建；停放的会话直接拆，切回来再按新配置建。
       * 没变化的会话一律不动，避免改 A 把 B 正在跑的任务打断。
       */
      const ids = new Set([...Object.keys(prevSessionModels), ...Object.keys(settings.conversationModels ?? {})]);
      for (const id of ids) {
        if (gatewaySignature(prevSessionModels[id] ?? null) === gatewaySignature(settings.conversationModels?.[id] ?? null)) continue;
        const old = runtimeForConversation(id);
        if (!old) continue;
        killRuntimeIntentionally(old);
        if (runtime === old) runtime = null;
        for (const [stored, rt] of [...parked.entries()]) if (rt === old) parked.delete(stored);
        for (const [k, host] of [...sessionHosts.entries()]) if (host === old) sessionHosts.delete(k);
        forgetPinnedRuntime(old);
      }
      linkPeers();
    }
    if (patch.gateway !== undefined) {
      const effective = settings.gateway ?? null;
      /*
       * 全局 gateway 只作用于没有钉模型的会话。钉住的会话有自己的 key/baseUrl，
       * setGateway() 会写进程级 env，打过去就会把另一条会话的凭据冲掉。
       */
      for (const rt of [runtime, ...parked.values()]) {
        if (rt && !isPinnedRuntime(rt)) await rt.call("setGateway", effective);
      }
      if (!effective) {
        /* 清空自定义网关：撤掉灌进环境的覆盖，下一次启动重新读 .env.local */
        for (const k of [
          "CEREBRO_LLM_API_KEY", "CEREBRO_LLM_BASE_URL",
          "CEREBRO_LLM_MODEL", "CEREBRO_LLM_PROVIDER_ID",
        ]) delete process.env[k];
      }
    }
    return settings;
  });

  /**
   * 网关连通性 / 额度测试。
   *
   * 刻意用渲染层表单里的当前值直连，不读 settings、不写盘、不动 process.env、
   * 不通知 runtime：测的是「用户刚填的这组值能不能用」，不是「运行时现在在用什么」。
   * 否则用户还没保存就得到一个「已连接」，反而更误导。
   */
  ipcMain.handle("cerebro:gateway:test", async (_e, cfg: Partial<GatewayConfig> | null) => {
    const c = cfg ?? {};
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    return probeGateway({
      baseUrl: text(c.baseUrl),
      apiKey: text(c.apiKey),
      model: text(c.model),
      providerId: text(c.providerId) || "custom",
      api: c.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
    });
  });

  /* ─────────── 安全中心：审计与备份目录 ─────────── */

  ipcMain.handle("cerebro:security-audit:list", (_e, limit?: number) =>
    listSecurityAudit(app.getPath("userData"), limit ?? 50));
  ipcMain.handle("cerebro:security-audit:clear", () => clearSecurityAudit(app.getPath("userData")));
  ipcMain.handle("cerebro:security-audit:export", () => exportSecurityAudit(app.getPath("userData")));
  ipcMain.handle("cerebro:backup:dir", () => {
    const dir = backupRoot(app.getPath("userData"), settings.tenantId);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch { /* 打开时不存在也能由 shell:open-path 处理 */ }
    return dir;
  });

  /**
   * 沙箱能力探测。
   *
   * 界面不能只看 mode 字段就显示"已隔离" —— docker 没装 / daemon 没起时
   * mode=docker 也是假的。这里返回真实探测结果，UI 据此显示可用性。
   */
  ipcMain.handle("cerebro:sandbox:probe", async () => {
    const d = probeDocker();
    const cfg = settings.security?.sandbox ?? DEFAULT_SANDBOX_CONFIG;

    /**
     * seatbelt 探测必须**实际跑一次 `--check`**，不能靠"模式选了 seatbelt"
     * 就认为可用：能不能 apply 取决于本进程是否已在某个沙箱里，
     * 这个事实只有试了才知道（见 seatbelt-exec.ts 文件头）。
     *
     * 失败不抛：探测本身失败也是一种结论，UI 要能显示"为什么不可用"。
     */
    let seatbelt: { ok: boolean; error?: string } = { ok: false };
    if (process.platform === "darwin") {
      try {
        const { probeSeatbelt } = await import("./core/seatbelt-exec.js");
        const p = probeSeatbelt();
        seatbelt = p.ok ? { ok: true } : { ok: false, error: p.error };
      } catch (e) {
        seatbelt = { ok: false, error: (e as Error).message };
      }
    } else {
      seatbelt = { ok: false, error: "seatbelt 仅 macOS 可用" };
    }

    /**
     * bwrap 探测：同一条原则（实际跑一次最小沙箱，不看 `--version`）。
     *
     * 不探测的话，Linux 用户在设置里点了「bubblewrap 沙盒」之后界面上
     * 没有任何反馈 —— 要等第一条命令被拒才知道没装。探测把这件事提前到
     * 设置页，并给出装包命令。
     */
    let bwrap: { ok: boolean; error?: string } = { ok: false };
    if (process.platform === "linux") {
      try {
        const { probeBwrap } = await import("./core/linux-sandbox.js");
        const p = probeBwrap();
        bwrap = p.ok ? { ok: true } : { ok: false, error: p.error };
      } catch (e) {
        bwrap = { ok: false, error: (e as Error).message };
      }
    } else {
      bwrap = { ok: false, error: "bwrap 仅 Linux 可用" };
    }

    return {
      docker: d,
      seatbelt,
      bwrap,
      image: cfg.image,
      imagePresent: d.ok ? probeImage(cfg.image) : false,
      mode: cfg.mode,
      isolation: describeIsolation(cfg),
    };
  });


  /**
   * 启动 Pi Runtime。
   *
   * 为什么由 Renderer 触发而不是 app ready 就启动：
   * 租户/会话身份可能由用户在界面上选，且信任级别在启动时要确定。
   * 启动失败必须把**原始错误**回给 Renderer —— 静默降级成"演示模式"
   * 是本项目明确拒绝的失败形态。
   */
  /**
   * pi:start 必须串行。
   *
   * 两个入口会同时打进来：渲染层连上后的 pi:start，以及启动恢复 / 定时任务
   * 里的 handlePiStart。并发两次就是**两个宿主进程 + 两份 runtime**，
   * 后者覆盖 runtime 变量，先建的那份随即被 onClose 判成「异常退出」清空 ——
   * 症状是 init 明明成功（宿主日志有 init-done），主进程却报
   * 「宿主未初始化 / Pi Runtime 未启动」。
   */
  let startChain: Promise<unknown> = Promise.resolve();
  const handlePiStart = (
    _e: unknown,
    opts: { tenantId?: string; conversationId?: string; trust?: TrustLevel; cwd?: string; projectId?: string },
  ) => {
    const run = startChain.then(() => startRuntime(_e, opts));
    /* 链断也要继续，否则一次失败会把后续 start 全部挂住 */
    startChain = run.catch(() => undefined);
    return run;
  };

  const startRuntime = async (_e: unknown, opts: { tenantId?: string; conversationId?: string; trust?: TrustLevel; cwd?: string; projectId?: string }) => {
      try {
        const tenantId = opts.tenantId || identity.tenantId;
        const conversationId = opts.conversationId || identity.conversationId;
        /**
         * 显式 start(id) 也要把 identity 跟过去。否则 UI 里不带 id 的 start()
         * （例如切完模型后的重建）会回到旧会话，界面显示 A、runtime 却建在 B。
         */
        if (opts.conversationId) identity.conversationId = conversationId;
        const sessionGateway = resolveSessionGateway(settings, conversationId);
        const pinned = isSessionModelPinned(settings, conversationId);
        /** 这条会话自己的指纹；普通会话等于全局 gateway，钉住的会话各算各的。 */
        const targetSig = sessionGatewaySignature(settings, conversationId);
        const globalSig = gatewaySignature(settings.gateway ?? null);
        /** 指纹不同的 parked runtime 绝不能接回：provider / pinnedModel 是建时钉死的。 */
        const matchesTargetGateway = async (rt: RuntimeHost): Promise<boolean> => {
          try {
            return (await rt.call<string>("gatewaySignature")) === targetSig;
          } catch {
            return false;
          }
        };

        /**
         * ★ 全局网关配置变了，普通会话必须整段重建。
         *
         * 钉了会话级模型的 runtime 不在这里动：它有自己的 key/baseUrl，既不该
         * 被全局热更冲掉，也不该因为别人换模型而被拆掉正在跑的任务。
         *
         * 实测故障：设置页换 key → saveSettings 落盘 → rt.start() → 命中
         * takeParked 直接把旧实例接回来（或 anyRuntimeBusy 只换视图），
         * 界面提示「已用新配置重启」，但旧实例里 provider / pinnedModel
         * 仍是启动时固化的旧 key，下一轮请求继续 402 成员余额不足。
         */
        const gatewayChanged = globalSig !== appliedGatewaySignature;
        if (gatewayChanged) {
          /**
           * 僵死兜底（2026-11-10 实测故障）：
           *
           * 网关收下请求后既不返回也不断开时，SDK 要等 5 分钟 HTTP 空闲
           * 超时才断，期间 taskLive 恒 true —— 用户改配置点「保存并重启」
           * 永远被「还有会话在执行」挡住，只能重启整个应用。
           *
           * 执行超过 3 分钟没有任何事件的会话按僵死处理：自动 abort 后
           * 放行重建。真在干活（有事件心跳）的会话仍然拦，错误里带上
           * 去哪停它的路径。
           */
          /**
           * 欠费 / 网关不可用时，模型会按间隔一直重试，taskLive 不会自己掉。
           * 那种会话已经不是「在干活」，是在空转等一个永远不会来的回复。
           * 先把这种空转停掉，再看还有没有真在干活的。
           */
          for (const [key, rt] of [...parked.entries()]) {
            if (isPinnedRuntime(rt)) continue;
            if (await rt.call<boolean>("abortIfStale") || await rt.call<boolean>("abortIfUnusable")) {
              killRuntimeIntentionally(rt);
              parked.delete(key);
              sessionHosts.delete(key);
            }
          }
          if (runtime && !isPinnedRuntime(runtime)
            && (await runtime.call<boolean>("abortIfStale") || await runtime.call<boolean>("abortIfUnusable"))) {
            const rk = runtime.conversationKey();
            killRuntimeIntentionally(runtime);
            sessionHosts.delete(rk);
            runtime = null;
            linkPeers();
          }
          if (await anyRuntimeBusy({ skipPinned: true })) {
            const names = await busySessionLabels({ skipPinned: true });
            const where = names.length > 0 ? `（${names.join("、")}）` : "";
            return {
              ok: false as const,
              error: `新配置已保存，新 Key 已即时生效；但还有会话正在执行${where}。点「停止执行中的会话」后再保存，或回到那条会话点停止`,
              busySessions: names,
            };
          }
          for (const [key, rt] of [...parked.entries()]) {
            if (isPinnedRuntime(rt)) continue;
            killRuntimeIntentionally(rt);
            parked.delete(key);
            sessionHosts.delete(key);
          }
          if (runtime && !isPinnedRuntime(runtime)) {
            const rk = registeredKeyFor(runtime) ?? runtime.conversationKey();
            killRuntimeIntentionally(runtime);
            sessionHosts.delete(rk);
            runtime = null;
          }
          /* killSharedHost 只拆普通会话共用的宿主；钉模型的会话各自独占进程，留着。 */
          killSharedHost();
          linkPeers();
        }

        /**
         * 同工作区切会话：复用已加载的模型 / 技能 / MCP。
         *
         * 对齐 WorkBuddy：agent 进程按 cwd 常驻，切最近会话只 loadSession，
         * 不拆进程。Pi 没有热切换 API，所以这里只跳过「拆 runtime + 重扫」。
         * 工作区变了、或本轮还在执行，adopt 会拒绝，下面照旧整段重建。
         */
        const current = runtime;
        /**
         * 已经在看这条会话，不要先把自己停放再判「还在跑所以只读」。
         *
         * 点「新建任务」不切 runtime。再点回同一条、或点顶部「查看会话」时，
         * 下面的 parkRuntime 会把事件槽清空，接着 anyRuntimeExecuting 返回
         * viewedOnly。界面收不到后续事件，审批卡也回不来，这一轮就被画成失败。
         * 原实例还在，直接接上事件槽。
         */
        const viewingKey = registeredKeyFor(current);
        if (
          current
          && (await matchesTargetGateway(current))
          && viewingKey != null
          && registeredKeyMatches(viewingKey, conversationId)
          && (!opts.projectId || viewingKey.startsWith(`${opts.projectId}::`))
          && (opts.projectId || !viewingKey.includes("::"))
        ) {
          attachProxyEventSinkTo(current, (e: RuntimeEvent) => pushFrom(current, e, viewingKey));
          linkPeers();
          void current.call("replayPendingApprovals");
          void current.call("replayTaskList");
          return {
            ok: true as const,
            workspace: current.workspace,
            tenantId,
            conversationId,
            model: current.modelName,
            reused: true as const,
            /**
             * 接回的这份实例可能还在跑。渲染层要据此把最后一轮画成
             * 「正在处理」而不是「已完成」—— 历史回填不带执行态，
             * 先画已完成、等下一个事件再翻回执行中，人会以为任务做完了。
             */
            executing: await current.call<boolean>("sessionBusy"),
          };
        }
        /**
         * 这条会话如果还停在审批或执行里，直接把它接回来。
         * 不能新建一份：两份运行时写同一个会话目录会抢文件。
         */
        /* 指纹不同的会话（含切到/切回会话级模型）一律不接，否则模型静默不换。 */
        let parkedHit = takeParked(conversationId, opts.projectId);
        if (parkedHit && !(await matchesTargetGateway(parkedHit))) {
          const staleKey = registeredKeyFor(parkedHit) ?? parkedHit.conversationKey();
          killRuntimeIntentionally(parkedHit);
          for (const [stored, rt] of [...parked.entries()]) if (rt === parkedHit) parked.delete(stored);
          sessionHosts.delete(staleKey);
          forgetPinnedRuntime(parkedHit);
          parkedHit = undefined;
        }
        if (parkedHit) {
          if (current && current !== parkedHit) {
            /*
             * 切走时一律停放，不拆。
             * sessionBusy 在工具轮间隙会漏。拆掉会 abort 还在跑的 bash，
             * 用户看到的就是“停一会儿再慢慢续上”。空闲的停放不占模型请求。
             */
            parkRuntime(current);
          }
          const parkedKey = registeredKeyFor(parkedHit) ?? parkedHit.conversationKey();
          attachProxyEventSinkTo(parkedHit, (e: RuntimeEvent) => pushFrom(parkedHit, e, parkedKey));
          runtime = parkedHit;
          linkPeers();
          void parkedHit.call("replayPendingApprovals");
          /* 接回的是本会话的 runtime，把它的清单重新推给 UI（切回来不该空着）。 */
          void parkedHit.call("replayTaskList");
          return {
            ok: true as const,
            workspace: parkedHit.workspace,
            tenantId,
            conversationId,
            model: parkedHit.modelName,
            reused: true as const,
            /** 同 current 分支：接回停放中的实例时，它的真实忙态要一起回界面。 */
            executing: await parkedHit.call<boolean>("sessionBusy"),
          };
        }
        /**
         * 切去另一条会话时，当前这条一律停放，不拆。
         *
         * 以前空闲才 adopt、忙才停放。工具轮之间 isStreaming 会先掉，
         * adopt 把还在跑的 bash dispose 掉，于是任务停一会儿再续上。
         * 切功能页本身不进这里；从功能页再点别的会话会进。
         * 停放不占模型请求，切回来再接原实例。
         */
        if (current) {
          parkRuntime(current);
          runtime = null;
          linkPeers();
        }

        /**
         * ADR-0017：worker 池已按进程隔离，viewedOnly 门禁（Script aborted
         * 保护）不再需要——任何时刻都可以新建宿主进程。
         * 保留原注释供历史追溯：42e5d91 的问题在新架构下不存在。
         */

        /**
         * 旧的 runtime 已在上面的 `parkRuntime(current)` 里停放（宿主继续跑、
         * 事件停推）。这里**不能**再 kill：新会话是并行宿主，A 的审批卡与
         * 未完成任务都要留在 A 自己的进程里等用户回去处理。
         * 唯一该 kill 的场景是"同一条会话重建"（下面 createRuntime 的
         * sessionHosts 检查里已覆盖），不是新会话。
         */

        pendingStartKey = opts.projectId ? `${opts.projectId}::${conversationId}` : conversationId;
        let created: RuntimeHost;
        try {
          created = await createRuntime({
            tenantId,
            conversationId,
            trust: opts.trust ?? settings.trust,
            cwd: opts.cwd,
            projectId: opts.projectId,
            gateway: sessionGateway,
            pinned,
          });
        } catch (e) {
          pendingStartKey = null;
          throw e;
        }
        pendingStartKey = null;
        runtime = created;
        if (pinned) pinnedSessionKeys.add(parkKey(created));
        else pinnedSessionKeys.delete(parkKey(created));
        linkPeers();
        /* 只有真的用这份配置建起来了，才把它记成「已应用」 */
        appliedGatewaySignature = globalSig;
        /**
         * 把 runtime 挂到 globalThis，**仅供门禁**（`verify:rewind`）。
         *
         * 为什么需要：验证"回退真的还原了文件"必须让文件先被真的改动。
         * 走模型要等 LLM 决定调 write，慢且不稳定 —— 门禁一旦不稳定就会被
         * 跳过，而"跳过"在本仓库等于假绿。
         *
         * 只在测试环境下暴露（`CEREBRO_E2E=1`），正常启动不挂：
         * 一个能直接改文件、绕审批的句柄不该常驻在真实用户进程里。
         * 代理层：CEREBRO_E2E 下给代理补 __debugExpose 兼容（原方法在宿主内）。
         */
        if (process.env.CEREBRO_E2E === "1") {
          (runtime as unknown as { __debugExpose?: () => void }).__debugExpose?.() ??
            (await runtime.call("__debugExpose"));
        }
        /**
         * 预算必须在 start() 之后立刻套上。
         *
         * 为什么不能只放在构造参数里就算了：`pi:start` 每次都会新建 runtime，
         * 预算若只存运行时字段，一次重启就回默认值。这里从 settings 读回，
         * 保证"改过就一直生效"。
         */
        await runtime.call("setMemoryBudget", settings.memoryBudgetBytes ?? 24 * 1024);

        // 启动后接着应用当前预设（预设是本进程持有的真实状态，不是 UI 装饰）
        const preset = settings.agents.find((a) => a.id === settings.activeAgentId);
        if (preset) {
          try {
            /**
             * `overrideTrust: false` —— 显式传入的 trust 优先于预设。
             *
             * pi:start 的 opts.trust 来自调用方明确的意图（设置页切换、
             * 门禁/集成脚本），而预设是"上次保存的偏好"。启动时让偏好
             * 覆盖刚下达的指令，等于指令无效。
             */
            await applyPreset(preset, { overrideTrust: opts.trust === undefined });
            /**
             * ★ 必须等技能重扫完成再让 start() 返回。
             *
             * 实测（2026-10-25）：setSkillDomains 触发的 reload 是异步的，
             * 而 start() 一返回前端就可能立刻发消息 —— 此时 reload 还没跑完，
             * 首轮请求用的是**旧的技能清单**（79 条全量），过滤形同虚设。
             * 症状极隐蔽：稍等一两秒再问就正常了，抓包时好时坏。
             *
             * 只在这一处等待：它是"会话刚开始"的唯一时机，等一次几十毫秒
             * 换"首轮就正确"；日常切域仍走不等待版（不能让界面假死）。
             */
            await runtime.call("reloadSkills");
          } catch (e) {
            console.warn(`[cerebro] 应用预设失败：${(e as Error).message}`);
          }
        }

        return {
          ok: true as const,
          workspace: runtime.workspace,
          tenantId,
          conversationId,
          model: runtime.modelName,
          /** 刚建的实例一定空闲；显式回传，别让调用方猜字段缺省的含义。 */
          executing: false as const,
        };
      } catch (e) {
        /* 会话宿主化后 start 的失败点更多（代理调用/事件回灌），必须留痕。 */
        console.error(`[cerebro] pi:start 失败：${(e as Error)?.stack ?? String(e)}`);
        runtime = null;
        return { ok: false as const, error: (e as Error).message };
      }
  };
  ipcMain.handle("pi:start", handlePiStart);

  ipcMain.handle("pi:prompt", async (_e, text: string, conversationId?: string) => {
    /*
     * 别的会话在跑，不能拦住这一条。
     *
     * runtime 为空只发生在「还没 start / 正在 start / 启动失败」。
     * 正在 start 就等到这条自己的 runtime 出来再发；
     * 没在 start 就是真的没起来，报未启动。
     * 用 anyRuntimeExecuting 当理由，会把「A 在跑」写成「B 不能发」。
     *
     * 带 conversationId 时打到那条会话自己的 runtime，不要求它正在被看。
     * 切回一条还在跑的会话再发，由那条自己排队，不抛 already processing。
     */
    const targetId = String(conversationId ?? "").trim();
    if (!runtime && !targetId) {
      if (pendingStartKey) await waitForRuntime(8_000);
    }
    const target = targetId ? runtimeForConversation(targetId) : runtime;
    if (!target) {
      return { ok: false, error: targetId ? "这条会话还没启动" : "Pi Runtime 未启动" };
    }
    try {
      /**
       * 脱敏代理（ADR-0013 P0）：开关默认关，关=零开销早退。
       * 替换发生在 prompt 进入 runtime 之前——模型、trace、记忆
       * 全链路只见占位符；还原表只在本次调用内存里，不落盘。
       * 会话豁免按 conversationId 前缀匹配 exemptPatterns。
       */
      let outgoing = text;
      let redactCount = 0;
      if (settings.redactProxy?.enabled) {
        const convId = target.currentConversationId();
        const exempt = settings.redactProxy.exemptPatterns ?? [];
        const patterns = exempt.some((p) => p && convId.includes(p)) ? [convId] : [];
        const r = redactText(text, patterns);
        outgoing = r.outbound;
        redactCount = r.count;
        if (redactCount > 0) {
          win?.webContents.send("cerebro:event", {
            type: "redacted",
            conversationId: convId,
            count: redactCount,
          });
        }
      }
      /**
       * 结构化上下文引用（context-reference.ts，借鉴 DSH file-reference）：
       * 解析 prompt 里的 @path / @"path with spaces" mention，验证存在性
       * 并把结构化引用块（绝对路径/mtime/目录性）追加在原文之后。
       * **绝不附带文件内容** —— 内容永远由模型自己 read（指针不是拷贝）。
       * 解析失败/无 mention 时原文直通，零开销早退。
       */
      try {
        const ws = target.workspace;
        if (ws) {
          const refs = applyContextReferences(outgoing, ws, CEREBRO_WORKSPACE);
          if (refs.resolved.length > 0) outgoing = refs.prompt;
        }
      } catch (e) {
        console.warn(`[cerebro] @ 引用解析失败（fail-open，原文直通）：${(e as Error).message}`);
      }

      await callRuntime(target, "prompt", outgoing);
      return { ok: true as const, redacted: redactCount };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  ipcMain.handle("pi:task-hold", async (_e, id: string, action: "pause" | "resume") => {
    if (!runtime) return { ok: false as const, error: "Pi Runtime 未启动" };
    return await runtime.call("holdTask",String(id ?? ""), action === "resume" ? "resume" : "pause");
  });

  ipcMain.handle("pi:steer", async (_e, text: string) => {
    if (!runtime) return { ok: false as const, error: "Pi Runtime 未启动" };
    try {
      /* 代理只暴露 call()：直调会在运行时抛 TypeError 并被下面的 catch 吞成静默失败。 */
      return await callRuntime(runtime, "steer", String(text ?? ""));
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  ipcMain.handle("pi:thinking", async (_e, level: string) => {
    if (!runtime) return { ok: false as const, error: "Pi Runtime 未启动" };
    return await runtime.call("setThinkingLevel",String(level ?? ""));
  });

  ipcMain.handle("pi:thinking:get", async () => await runtime?.call("thinkingLevel") ?? null);

  ipcMain.handle("pi:steer:clear", async () => {
    if (!runtime) return [] as string[];
    try {
      return await runtime.call("clearSteerQueue");
    } catch {
      return [] as string[];
    }
  });

  /**
   * 设置页换 Key 被挡住时用：停掉所有还占着执行态的会话，包括侧栏里
   * 那条用户在设置页看不见停止按钮的。只停执行，不拆进程——
   * 审批卡还在的会话不动，那是等人点的，不是空转。
   */
  ipcMain.handle("pi:abortBusy", async () => {
    const all: Array<[string, RuntimeHost]> = [
      ...(runtime ? [["", runtime] as [string, RuntimeHost]] : []),
      ...parked.entries(),
    ];
    const stopped: string[] = [];
    for (const [key, rt] of all) {
      let executing = false;
      try { executing = await rt.call<boolean>("sessionExecuting"); } catch { executing = false; }
      if (!executing) continue;
      try { await rt.call("abort"); } catch { /* 宿主已退出 = 已经停了 */ }
      const id = (key || rt.conversationKey()).split("::").pop() || key;
      stopped.push(id);
    }
    return { ok: true as const, stopped };
  });

  ipcMain.handle("pi:abort", async () => {
    /*
     * 只中止当前正在看的这一条。
     * 没有 runtime 说明正在看的是只读历史，停靠中的任务不能被顺手 abort。
     */
    if (!runtime) return { ok: true as const, skipped: true as const, restored: [] as string[] };
    /**
     * 宿主可能在 yield 期间退出（重建 / dispose / 崩溃）。对着死代理发 RPC
     * 会抛「宿主进程已退出」，界面表现为「点停止没反应」——
     * 而此刻目标进程已经没了，等价于「已停止」，不该报错。
     */
    if (!runtime.alive()) {
      return { ok: true as const, skipped: true as const, restored: [] as string[] };
    }
    try {
      const restored = await callRuntime<string[]>(runtime, "abort");
      return { ok: true as const, restored: restored ?? [] };
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (/宿主进程已退出|宿主进程被终止/.test(msg)) {
        return { ok: true as const, skipped: true as const, restored: [] as string[] };
      }
      throw e;
    }
  });

  ipcMain.handle("pi:undo", async () => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("undoLastEdit");
  });

  ipcMain.handle("pi:compact", async (_e, instructions?: string) => {
    try {
      await runtime?.call("compact", instructions);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 最近一次压缩实际下发的指令。
   *
   * 用途：界面能直接显示「这次压缩要求摘要保留什么」，门禁也能拿到
   * 真实下发值（而不是只验证 pure function 返回了什么）。
   */
  ipcMain.handle("pi:compact:instructions", async () =>
    (await runtime?.call("compactionInstructionsInfo")) ?? { instructions: "", explicit: false, domains: [] },
  );

  /**
   * 最近一次压缩后重读的结果。
   *
   * 为什么必须有这个查询口：重读是**静默发生的**（fail-open，失败只打
   * 日志）。没有可观测出口时，"重读没生效"和"重读跳过了所有文件"在
   * 外部表现完全一样 —— 都只是"上下文里没有文件内容"。
   */
  ipcMain.handle("pi:compact:recall", async () => await runtime?.call("recallInfo") ?? null);

  ipcMain.handle("pi:trust", async (_e, trust: TrustLevel) => {
    await runtime?.call("setTrust",trust);
    settings = writeSettings({ ...settings, trust });
    return { ok: true as const };
  });

  /**
   * 自治度策略热更。
   *
   * 与 pi:trust 同一条路径：**先改运行时（当下生效）、再落盘（下次还在）**。
   * 顺序不能反 —— 反了的话磁盘写成功但运行时拒绝（脏值）就会出现
   * "设置显示已保存、实际没生效"，这是本项目最讨厌的失败形态。
   * 这里以运行时 sanitize 后的结果为唯一真相，把它写回磁盘。
   */
  ipcMain.handle("pi:workgraph:mode", async (_e, enabled: boolean) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return runtime.call("setWorkGraphMode", enabled === true);
  });

  ipcMain.handle("pi:policy", async (_e, policy: unknown, opts?: { persist?: boolean }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    const applied = await runtime.call("setPolicy",policy);
    /**
     * 规划模式的 plan-only 是停留期间的临时闸，不是用户改档。
     * persist=false 时只改运行时：当下拒绝写和执行，退出后由调用方
     * 再下发原来的档。若这里也落盘，重开窗口会停在「仅规划」。
     */
    if (opts?.persist !== false) {
      settings = writeSettings({ ...settings, policy: applied as never });
    }
    return { ok: true as const, policy: applied };
  });

  /** 当前策略（重开/切页后回读，避免 UI 与主进程各存一份）。 */
  ipcMain.handle("pi:policy:get", async () => ({
    policy: (await runtime?.call("currentPolicy")) ?? settings.policy,
    summary: (await runtime?.call("policySummaryText")) ?? "",
    allowed: (await runtime?.call("policyAllowStats")) ?? [],
  }));

  ipcMain.handle("pi:fork-points", async () => await runtime?.call("getUserMessages") ?? []);

  ipcMain.handle("pi:navigate", async (_e, entryId: string) => {
    try {
      await runtime?.call("navigateTree", entryId);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /* ─────────── 二级页面的真实数据源 ─────────── */

  /** 全量快照：智能体 / 会话树 / 任务中心 / 工具箱 / 设置 都从这里取。 */
  /**
   * 轨迹事件流（只读）。
   *
   * 单独一个 IPC 而不是塞进 snapshot：snapshot 每几秒被轮询一次，
   * 而轨迹是全量历史（可能上千行），跟着轮询会白读磁盘。
   * 只在用户主动打开回放/导出时才取。
   */
  ipcMain.handle("cerebro:trajectory", async () => {
    return await runtime?.call("trajectory") ?? { events: [], summary: { total: 0, toolCalls: 0, failures: 0, blocked: 0 } };
  });

  /**
   * 轨迹深度详情（只读）。
   *
   * 与 cerebro:trajectory 分开：它读的是 Pi session（内存），可能带回
   * 几 MB 的 thinking / 工具结果原文。跟着 trajectory 一起返回会让
   * "只想看事件链"的调用也背上全量原文的体积。用户展开详情时才取。
   */
  ipcMain.handle("cerebro:trajectory:deep", async () => {
    return await runtime?.call("trajectoryDeep") ?? {
      systemPrompt: null, systemSections: null, toolsAdded: null,
      assistantRequests: [], thinkingBlocks: [], toolResults: [], sessionFile: null,
    };
  });

  /**
   * 导出轨迹为 Markdown（写入 .cerebro/exports/，不改动 trace.jsonl）。
   *
   * 导出后直接把文件在系统里揭示出来 —— 用户点"导出"的意图是
   * "我要拿到这个文件"，不是"帮我在某个隐藏目录生成一个"。少一步找路。
   */
  ipcMain.handle("cerebro:trajectory:export", async () => {
    const r = await runtime?.call<{ ok: boolean; file?: string }>("exportTrajectory");
    if (r && r.ok && r.file) shell.showItemInFolder(r.file);
    return r ?? { ok: false as const, error: "运行时未启动" };
  });

  /**
   * 浏览器能力分两边看。
   * 主进程回答「窗口内浏览器宿主在不在」。
   * 会话进程回答「模型此刻能不能看见 cortex_* 工具」。
   * 两边不能互相代替：宿主在主进程，工具注册在会话进程。
   */
  ipcMain.handle("cerebro:browser:capability", async () => {
    const main = browserCapabilityProbe();
    const session = await runtime?.call<ReturnType<typeof browserCapabilityProbe>>("browserCapability").catch((err: Error) => ({
      process: "session-host" as const,
      inAppHost: false,
      inAppReason: err.message,
      externalConstructable: false,
      externalReason: err.message,
      toolNames: [] as string[],
      activeToolNames: [] as string[],
    }));
    return { main, session: session ?? null };
  });

  ipcMain.handle("cerebro:snapshot", async (): Promise<RuntimeSnapshot | null> => {
    if (!runtime) return null;
    /* ADR-0017：代理动态转发返回 Promise，必须 await 拿真快照 */
    return (await runtime.call<RuntimeSnapshot | null>("snapshot")) ?? null;
  });

  /**
   * 检查点列表 —— 「回退」菜单的数据源。
   *
   * 返回的每一项同时带对话侧（SDK 的 entryId）与文件侧（我们索引里的
   * 快照数），UI 才能区分「这一轮能不能连代码一起退」。
   */
  ipcMain.handle("cerebro:checkpoints", async () => {
    if (!runtime) return { ok: false, error: "运行时未启动", items: [] };
    try {
      return { ok: true, items: await runtime.call("listCheckpoints") };
    } catch (e) {
      return { ok: false, error: (e as Error).message, items: [] };
    }
  });

  /** 回退到某个检查点（文件 / 对话 / 两者）。 */
  ipcMain.handle(
    "cerebro:rewind",
    async (
      _e,
      req: { entryId: string; scope: "both" | "code" | "conversation"; codeId?: string },
    ) => {
      if (!runtime) return { ok: false, reason: "运行时未启动" };
      if (!req?.entryId) return { ok: false, reason: "缺少 entryId" };
      /**
       * scope 用白名单校验。
       *
       * 这个参数决定"要不要动磁盘文件"，从渲染进程传进来的东西不能直接信
       * —— 传个 `"all"` 之类拼错的字符串落到 default 分支就可能变成
       * both，把用户不打算回退的代码一起还原了。
       */
      const scope = req.scope === "code" || req.scope === "conversation" ? req.scope : "both";
      try {
        return await runtime.call("rewind", req.entryId, scope, req.codeId);
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  );

  /**
   * 门禁专用：不经模型，直接走一遍「开检查点 → 拍快照」。
   *
   * ## 为什么走 IPC 而不是 `app.evaluate` 里摸 globalThis
   *
   * `app.evaluate` 的执行上下文与主进程模块作用域**不共享 globalThis**
   * （实测拿到 undefined）。而 IPC 就是产品真实的调用路径，用它验证反而
   * 更贴近实际。
   *
   * 用 `CEREBRO_E2E=1` 兜住：正常启动时这个 handler 直接拒绝，
   * 不给外部留一个能绕审批改文件的入口。
   */
  ipcMain.handle(
    "cerebro:e2e-checkpoint",
    async (_e, req: { prompt: string; writes: Array<{ tool: string; path: string; content?: string }> }) => {
      if (process.env.CEREBRO_E2E !== "1") return { ok: false, reason: "非测试环境" };
      if (!runtime) return { ok: false, reason: "运行时未启动" };
      const fsMod = await import("node:fs");
      try {
        const id = await runtime.call("__debugBeginCheckpoint", req.prompt);
        for (const w of req.writes) {
          /* 与 tool_call 钩子里完全相同的调用顺序：先快照，再写 */
          await runtime.call("__debugSnapshotForTool", w.tool, { path: w.path });
          if (typeof w.content === "string") fsMod.writeFileSync(w.path, w.content);
        }
        return { ok: true, checkpointId: id, current: await runtime.call("__debugCheckpointCurrent") };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  );

  /**
   * 历史消息：切换会话 / 重开应用后回填界面。
   *
   * 与事件流互补 —— 事件流只覆盖本次进程内新发生的事，
   * 恢复出来的会话不会重放事件，必须靠这里读一次。
   */
  /**
   * 规则级审批：重载规则文件（用户改完规则后热更）。
   *
   * 不需要 E2E 门控 —— 它只读文件、不执行任何操作，最坏情况是把
   * 用户自己写错的规则读成"没有规则"，那等同于该功能未启用。
   */
  ipcMain.handle("cerebro:reload-rules", async () => {
    if (!runtime) return { ok: false, rules: 0, path: null as string | null };
    try {
      const n = await runtime.call("reloadApprovalRules");
      return { ok: true, rules: n, path: await runtime.call("approvalRulesPath") };
    } catch (e) {
      return { ok: false, rules: 0, path: null, reason: (e as Error).message };
    }
  });

  /** 用户 hooks：重载配置（改完不必重启）。 */
  ipcMain.handle("cerebro:reload-hooks", async () => {
    if (!runtime) return { enabled: false, count: 0, errors: ["运行时未启动"] };
    try {
      return await runtime.call("reloadUserHooks");
    } catch (e) {
      return { enabled: false, count: 0, errors: [(e as Error).message] };
    }
  });

  /**
   * 用户 hooks 的当前状态（含解析错误 —— 配置写错必须让人看见）。
   *
   * **不依赖 runtime**：运行时是懒启动的，用户在启动前查状态是常态
   * （他就是想先看看配置对不对）。直接读磁盘，判断依据与 runtime 一致
   * （同一个 `loadUserHooks`），所以两边不会给出不同答案。
   */
  ipcMain.handle("cerebro:plugins:list", async () => {
    const { pluginsRoot, snapshotPlugins } = await import("./core/plugin-manifest.js");
    return snapshotPlugins(pluginsRoot(app.getPath("userData")) ?? undefined);
  });
  ipcMain.handle("cerebro:plugins:set-hooks", async (_e, id: string, enabled: boolean) => {
    const { pluginsRoot, setPluginHooksEnabled } = await import("./core/plugin-manifest.js");
    const root = pluginsRoot(app.getPath("userData"));
    if (!root) return { ok: false as const, error: "userData 未就绪" };
    return setPluginHooksEnabled(root, String(id ?? ""), enabled === true);
  });

  /**
   * 插件面板：列表 / 审批 / 撤销。
   *
   * 信任模型见 core/panel-approvals.ts：装 ≠ 批，逐版本审批（entry 的
   * sha256），更新失效，随时撤销。**abs 只对 approved 状态返回**——
   * 未审批的面板连加载地址都拿不到，这是注入的最后一道门。
   */
  ipcMain.handle("cerebro:panels:list", async () => {
    const { pluginsRoot, listPlugins } = await import("./core/plugin-manifest.js");
    const { loadPanelApprovals, panelState } = await import("./core/panel-approvals.js");
    const root = pluginsRoot(app.getPath("userData"));
    if (!root) return [];
    const { loaded } = listPlugins(root);
    const approvals = loadPanelApprovals(app.getPath("userData"));
    const out = [];
    for (const p of loaded) {
      for (const panel of p.panels) {
        const state = panelState(panel.hash, approvals[`${p.id}/${panel.id}`]);
        out.push({
          pluginId: p.id,
          pluginName: p.manifest.name || p.id,
          panelId: panel.id,
          title: panel.title,
          state,
          /** 仅已审批的给加载地址；unapproved/stale 只给 id 供审批操作。 */
          abs: state === "approved" ? panel.abs : null,
        });
      }
    }
    return out;
  });
  ipcMain.handle("cerebro:panels:approve", async (_e, pluginId: string, panelId: string) => {
    const { pluginsRoot, listPlugins } = await import("./core/plugin-manifest.js");
    const { approvePanel } = await import("./core/panel-approvals.js");
    const root = pluginsRoot(app.getPath("userData"));
    if (!root) return { ok: false as const, error: "userData 未就绪" };
    const { loaded } = listPlugins(root);
    const plugin = loaded.find((p) => p.id === String(pluginId ?? ""));
    const panel = plugin?.panels.find((x) => x.id === String(panelId ?? ""));
    if (!plugin || !panel) return { ok: false as const, error: "插件或面板不存在（可能刚更新过，请刷新）" };
    try {
      approvePanel(app.getPath("userData"), { pluginId: plugin.id, panelId: panel.id, hash: panel.hash });
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });
  ipcMain.handle("cerebro:panels:revoke", async (_e, pluginId: string, panelId: string) => {
    const { revokePanel } = await import("./core/panel-approvals.js");
    const r = revokePanel(app.getPath("userData"), String(pluginId ?? ""), String(panelId ?? ""));
    return r.ok ? { ok: true as const } : { ok: false as const, error: "撤销写入失败，请重试" };
  });

  /**
   * 面板数据通道（T1）：panel iframe 的请求经渲染层转发到这里裁决。
   *
   * kind 白名单在主进程（不是渲染层）——即使渲染层被篡改，白名单外的
   * 数据也拿不到。T1 只有一个 trajectory：runtime 的只读投影
   * （trace.jsonl + outcomes.jsonl 合并），面板零写权限，加数据类型
   * 必须先在 panel-data.ts 的 PANEL_DATA_KINDS 登记并过门禁。
   */
  ipcMain.handle("cerebro:panel:data", async (_e, req: { pluginId?: unknown; requestId?: unknown; kind?: unknown }) => {
    const { parsePanelDataRequest, panelDataOk, panelDataError } = await import("./core/panel-data.js");
    const parsed = parsePanelDataRequest({ type: "request", requestId: req?.requestId, payload: { kind: req?.kind, args: (req as { args?: unknown })?.args } });
    if (!parsed) return panelDataError(typeof req?.requestId === "string" ? req.requestId : "", "请求信封不合法");
    try {
      if (parsed.kind === "trajectory") {
        const empty = { events: [] as unknown[], summary: {} as Record<string, unknown> };
        const data = (await runtime?.call("trajectory")) ?? empty;
        return panelDataOk(parsed.requestId, data);
      }
      if (parsed.kind === "export-training") {
        const { parseTrainingExportArgs, redactForExport, TRAINING_EXPORT_FORMAT } = await import("./core/panel-data.js");
        const parsedArgs = parseTrainingExportArgs(parsed.args);
        if ("error" in parsedArgs) return panelDataError(parsed.requestId, parsedArgs.error);
        // 导出边界：脱敏在写盘前（训练数据会离开本机），路径固定不可由面板指定
        const { content, redacted } = redactForExport(parsedArgs.content);
        const dir = path.join(CEREBRO_WORKSPACE, ".cerebro", "exports");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `training-${Date.now()}.jsonl`);
        fs.writeFileSync(file, `${content.endsWith("\n") ? content : content + "\n"}`, "utf-8");
        const count = content.split("\n").filter((l) => l.trim()).length;
        return panelDataOk(parsed.requestId, { ok: true, file, count, redacted, format: TRAINING_EXPORT_FORMAT });
      }
      if (parsed.kind === "training-samples") {
        const { buildTrainingSamples } = await import("./core/panel-data.js");
        const data = (await runtime?.call("trajectory")) ?? { events: [] };
        return panelDataOk(parsed.requestId, {
          samples: buildTrainingSamples(((data as { events?: unknown[] }).events ?? []) as Parameters<typeof buildTrainingSamples>[0]),
        });
      }
      if (parsed.kind === "train-submit") {
        const { parseTrainSubmitArgs, redactForExport, normalizeTrainingBaseUrl, samplesToJsonl } = await import("./core/panel-data.js");
        const parsedArgs = parseTrainSubmitArgs(parsed.args);
        if ("error" in parsedArgs) return panelDataError(parsed.requestId, parsedArgs.error);
        const cfg = settings.trainingService;
        if (!cfg?.baseUrl || !cfg.apiKey) return panelDataError(parsed.requestId, "未配置训练服务——到 设置 → 通用 里填端点与密钥");
        const base = normalizeTrainingBaseUrl(cfg.baseUrl);
        if (!base) return panelDataError(parsed.requestId, "训练服务端点必须形如 https://host[:port]");
        // 导出边界同样适用于云端：写盘那道脱敏在这里再来一遍
        const { content, redacted } = redactForExport(parsedArgs.content);
        const model = parsedArgs.model ?? cfg.model ?? "gpt-4o-mini-2024-07-18";
        try {
          // OpenAI 兼容两步：上传训练文件 → 建微调任务
          const blob = new Blob([content], { type: "application/jsonl" });
          const form = new FormData();
          form.append("purpose", "fine-tune");
          form.append("file", blob, "training.jsonl");
          const upRes = await fetch(`${base}/v1/files`, { method: "POST", headers: { Authorization: `Bearer ${cfg.apiKey}` }, body: form });
          if (!upRes.ok) return panelDataError(parsed.requestId, `文件上传失败 ${upRes.status}`);
          const up = (await upRes.json()) as { id?: string };
          if (!up.id) return panelDataError(parsed.requestId, "上传响应缺文件 id");
          const jobRes = await fetch(`${base}/v1/fine_tuning/jobs`, {
            method: "POST",
            headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ training_file: up.id, model }),
          });
          const job = (await jobRes.json()) as { id?: string; status?: string; error?: { message?: string } };
          if (!jobRes.ok || !job.id) return panelDataError(parsed.requestId, `建任务失败 ${jobRes.status}: ${job.error?.message ?? ""}`.slice(0, 180));
          console.warn(`[cerebro] 训练任务已提交：job=${job.id} model=${model} file=${up.id} samples=${content.split("\n").filter((l) => l.trim()).length} redacted=${redacted}`);
          return panelDataOk(parsed.requestId, { jobId: job.id, status: job.status ?? "queued", model, uploadedFileId: up.id });
        } catch (err) {
          return panelDataError(parsed.requestId, `训练服务不可达：${err instanceof Error ? err.message.slice(0, 120) : "网络错误"}`);
        }
      }
      if (parsed.kind === "train-status") {
        const { parseTrainStatusArgs, normalizeTrainingBaseUrl } = await import("./core/panel-data.js");
        const parsedArgs = parseTrainStatusArgs(parsed.args);
        if ("error" in parsedArgs) return panelDataError(parsed.requestId, parsedArgs.error);
        const cfg = settings.trainingService;
        if (!cfg?.baseUrl || !cfg.apiKey) return panelDataError(parsed.requestId, "未配置训练服务");
        const base = normalizeTrainingBaseUrl(cfg.baseUrl);
        if (!base) return panelDataError(parsed.requestId, "训练服务端点不合法");
        try {
          const res = await fetch(`${base}/v1/fine_tuning/jobs/${parsedArgs.jobId}`, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
          const job = (await res.json()) as { id?: string; status?: string; fine_tuned_model?: string; error?: { message?: string } };
          if (!res.ok) return panelDataError(parsed.requestId, `查询失败 ${res.status}: ${job.error?.message ?? ""}`.slice(0, 180));
          // 密钥绝不回面板：只挑任务状态字段
          return panelDataOk(parsed.requestId, { jobId: job.id ?? parsedArgs.jobId, status: job.status, fineTunedModel: job.fine_tuned_model });
        } catch (err) {
          return panelDataError(parsed.requestId, `训练服务不可达：${err instanceof Error ? err.message.slice(0, 120) : "网络错误"}`);
        }
      }
      return panelDataError(parsed.requestId, `未知的 data kind：${parsed.kind}`);
    } catch (err) {
      return panelDataError(parsed.requestId, err instanceof Error ? err.message : String(err));
    }
  });

  ipcMain.handle("cerebro:hooks-info", async () => {
    const { loadUserHooks, hooksPath } = await import("./core/user-hooks-runner.js");
    const dir = process.env.CEREBRO_USER_DATA ?? app.getPath("userData");
    const cfg = loadUserHooks(dir);
    return { enabled: cfg.enabled, count: cfg.hooks.length, errors: cfg.errors, path: hooksPath(dir) };
  });

  /** 当前生效的规则条数与文件路径（UI 展示）。 */
  ipcMain.handle("cerebro:rules-info", async () => {
    if (!runtime) return { rules: 0, path: null as string | null, items: [] as string[] };
    const rules = (await runtime.call("currentApprovalRules") as Array<{ action: string; raw: string }>) ?? [];
    return {
      rules: rules.length,
      path: await runtime.call("approvalRulesPath") as string | null,
      items: rules.map((r: { action: string; raw: string }) => `${r.action} ${r.raw}`),
    };
  });

  /**
   * 审批裁决的测试出口 —— 走真实 `gateShell`，不执行工具。
   *
   * `CEREBRO_E2E=1` 门控与 `e2e-checkpoint` 同理：正常启动时直接拒绝，
   * 不给外部留一个"查询任意命令会不会被拦"的探针。
   */
  ipcMain.handle(
    "cerebro:e2e-gate",
    async (_e, req: { tool: string; args: unknown }) => {
      if (process.env.CEREBRO_E2E !== "1") return { ok: false, reason: "非测试环境" };
      if (!runtime) return { ok: false, reason: "运行时未启动" };
      try {
        const r = await runtime.call<{ outcome: string; reason: string }>("__debugGate", req.tool, req.args);
        return { ok: true, ...r };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  );

  /**
   * `task` 工具的测试出口 —— 只跑**参数校验 + 形态判定**，不真的派子代理。
   *
   * 为什么不真跑：真跑要调模型、耗时且不确定，门禁会变得又慢又飘。
   * 而这里要证明的两件事都在派发**之前**：
   *   1. 非法参数被拒（不烧钱）
   *   2. `decideShape` 会拦下不该拆的目标（"按工种拆"这种最差形态）
   *
   * 第 2 条是关键 —— 模型能自派子代理，但**没有**"想拆就能拆"的权力。
   */
  ipcMain.handle(
    "cerebro:e2e-task-shape",
    async (_e, req: { goal: string }) => {
      if (process.env.CEREBRO_E2E !== "1") return { ok: false, reason: "非测试环境" };
      try {
        if (!runtime) return { ok: false, reason: "运行时未启动" };
        const { normalizeTaskArgs } = await import("./core/task-tool.js");
        const norm = normalizeTaskArgs({ goal: req?.goal });
        if (!norm.ok) return { ok: false, rejectedBy: "args", error: norm.error };
        /**
         * ★ 必须走 runtime 的同一个方法，**不能**在这里自己调 decideShape。
         *
         * 踩过：这里原本自己调一份，而真实派发走 `runTaskTool` 里另一份。
         * 我把真实的那个 `explicitlyRequested` 改成 true（等于让模型想拆
         * 就能拆），门禁一条都没红 —— 因为它测的不是那条路径。
         * 共用 `decideTaskShape` 才能保证"测的就是跑的"。
         */
        const shape = await runtime.call<Record<string, unknown>>("decideTaskShape", norm.goal);
        return { ok: true, ...shape };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  );

  ipcMain.handle("cerebro:history", async (_e, req?: { conversationId?: string; projectId?: string }): Promise<HistoryMessage[]> => {
    const id = String(req?.conversationId ?? "").trim();
    if (!id) return await runtime?.call("history") ?? [];
    const ck = (await runtime?.call<string>("conversationKey")) ?? "";
    const viewing = ck === id || ck.endsWith(`::${id}`);
    if (viewing) return await runtime?.call("history") ?? [];
    const parkedHit = runtimeForConversation(id);
    if (parkedHit) return await parkedHit.call("history");
    const root = projectRootFor(String(req?.projectId ?? ""), identity.tenantId);
    return readConversationHistory({
      tenantId: identity.tenantId,
      conversationId: id,
      projectRoot: root,
    });
  });

  /**
   * 可用技能（skills）。输入框 `/` 补全的数据源。
   * 来自 Pi 的资源加载器扫描结果，没装技能就是空数组。
   */
  ipcMain.handle("cerebro:skills", async () => await runtime?.call("listSkills") ?? []);

  /* ─────────── 长期记忆（租户级 MEMORY.md，每轮注入系统提示） ─────────── */

  ipcMain.handle("cerebro:memory", async () =>
    (await runtime?.call("memoryInfo")) ?? { path: "", exists: false, content: "", enabled: true },
  );

  /**
   * 注入探针：本轮**实际**会注入给模型的记忆正文。
   *
   * 与 `cerebro:memory` 的区别：那个读的是租户级 MEMORY.md 文件内容，
   * 这个是**经过收集、去重、预算裁剪与分段渲染之后**的结果。
   * 两者不一致正是缺陷所在（项目事实收集到了但渲染阶段漏掉），
   * 所以需要一个能看到"最终形态"的口。
   */
  ipcMain.handle("cerebro:memory:injection", async () => await runtime?.call("memoryInjectionProbe") ?? "");

  /**
   * 记忆分域迁移（默认 dryRun，只出计划不落盘）。
   *
   * 默认 dryRun 而非直接执行：这个操作会往 `memory/domains/` 写文件，
   * 分类错了虽不毁数据（只复制不删），但会让模型读到错位的域事实。
   * 让用户先看一眼"哪条归到哪域"，是这类操作唯一负责任的做法。
   */
  ipcMain.handle("cerebro:memory:migrate", async (_e, payload?: { dryRun?: boolean }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    try {
      return await runtime.call("migrateMemoryDomains",{ dryRun: payload?.dryRun !== false });
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 日记（agent_end 自动落盘的轮次记录，读最近 2 天）。 */
  ipcMain.handle("cerebro:diary", async () => 
    await runtime?.call("diaryInfo") ?? { path: "", exists: false, content: "" },
  );

  /** 删除会话（连目录一起删；当前活跃会话会被拒绝）。 */
  ipcMain.handle("cerebro:conversations:delete", async (_e, id: string) => 
    await runtime?.call("deleteConversation",id) ?? { ok: false as const, error: "运行时未启动" },
  );

  /** 重命名只改显示名。目录名保持不变，日期和 id 都不跟着变。 */
  ipcMain.handle("cerebro:conversations:rename", async (_e, id: string, title: string) => 
    await runtime?.call("renameConversation",id, title) ?? { ok: false as const, error: "运行时未启动" },
  );

  /** 把未归属会话搬进已有工作空间。当前会话拒绝移动。 */
  ipcMain.handle("cerebro:conversations:move", async (_e, id: string, projectId: string) => 
    await runtime?.call("moveConversationToProject",id, projectId) ?? { ok: false as const, error: "运行时未启动" },
  );

  /**
   * 在独立窗口打开同一个会话。
   *
   * 不能在当前进程再开一个 BrowserWindow：主进程只有一份 runtime，
   * 两个窗口会抢同一条事件流，后发出的消息写进先打开的会话。
   * 这里另起一个 Electron 进程，并用启动参数指定会话 id。会话目录仍是同一份。
   */
  ipcMain.handle("cerebro:conversations:open-window", async (_e, id: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(String(id ?? ""))) {
      return { ok: false as const, error: "非法的会话 ID" };
    }
    try {
      const child = spawn(process.execPath, [...process.argv.slice(1), `--conversation=${id}`], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, CEREBRO_CONVERSATION_ID: id },
      });
      child.unref();
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: `打开独立窗口失败：${(err as Error).message}` };
    }
  });

  /** 工作区空间占用（真实递归统计，按类分）。 */
  ipcMain.handle("cerebro:workspace-stats", async () => 
    await runtime?.call("workspaceStats") ?? { root: "", totalBytes: 0, totalFiles: 0, buckets: [] },
  );

  /** 清理可清理项（会话快照 / 证据链日志）。 */
  ipcMain.handle("cerebro:workspace-clean", async (_e, key: string) => 
    await runtime?.call("cleanWorkspace",key) ?? { ok: false as const, error: "运行时未启动" },
  );

  /** 上下文用量分布（按消息来源分类，含估算标注）。 */
  ipcMain.handle("cerebro:context-breakdown", async () => 
    await runtime?.call("contextBreakdown") ?? null,
  );

  ipcMain.handle("cerebro:memory:save", async (_e, payload: { content: string; enabled: boolean }) => {
    // 开关也要落盘：下次启动保持用户的选择
    settings = writeSettings({ ...settings, memoryEnabled: payload.enabled });
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("saveMemory",payload.content, payload.enabled);
  });

  /** 用户画像层（USER.md）保存。 */
  ipcMain.handle("cerebro:memory:save-profile", async (_e, payload: { content: string }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("saveUserProfile",payload.content);
  });

  /** 手动触发一次自动萃取（force=true 绕过节流）。 */
  ipcMain.handle("cerebro:memory:extract", async (_e, payload?: { turnText?: string }) => {
    if (!runtime) return { applied: 0, skipped: 0 };
    if (typeof payload?.turnText === "string") await runtime.call("noteTurnText", payload.turnText);
    return await runtime.call("runMemoryExtract", true);
  });

  /** 自动萃取开关：落盘 + 即时生效。 */
  ipcMain.handle("cerebro:memory:auto", async (_e, payload: { enabled: boolean }) => {
    settings = writeSettings({
      ...settings,
      memoryAutoExtract: payload.enabled === true,
    });
    await runtime?.call("setMemoryAutoExtract",payload.enabled === true);
    return { ok: true as const, enabled: payload.enabled === true };
  });

  /**
   * 技能沉淀审批：落盘 + 即时生效。
   *
   * 默认开。关了之后重复做法会直接安装，用户看不到确认卡。
   * 所以这里必须把显式 false 写进设置文件，不能只改运行时。
   */
  ipcMain.handle("cerebro:skill:approval", async (_e, payload: { enabled: boolean }) => {
    const enabled = payload.enabled !== false;
    settings = writeSettings({
      ...settings,
      skillWriteApproval: enabled,
    });
    await runtime?.call("setSkillWriteApproval",enabled);
    return { ok: true as const, enabled };
  });

  /**
   * 记忆注入预算（字节）。0 或负数 = 不限（回到改造前行为）。
   *
   * 为什么做成可调：预算该多大取决于"记忆里装什么"，因人而异。
   * 写死会让记忆多但重要的用户无故丢事实；可调也让排查时能把它
   * 摘掉做对照 —— 这是定位"为什么这条记忆没进来"的必要手段。
   */
  ipcMain.handle("cerebro:memory:budget", async (_e, payload: { bytes: number }) => {
    try {
      /**
       * 落盘 + 即时生效。只改运行时字段的话，一次 `pi:start` 就回到默认 ——
       * 用户会看到"设置保存了但下次没用"，而界面显示一切正常。
       */
      settings = writeSettings({
        ...settings,
        memoryBudgetBytes: payload.bytes,
      });
      runtime && void await runtime.call("setMemoryBudget", settings.memoryBudgetBytes ?? 24 * 1024);
      return { ok: true as const, bytes: settings.memoryBudgetBytes };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /* ─────────── 记忆清理（逐条确认，刻意无批量入口） ─────────── */

  /**
   * 列出需要人工过目的条目（aging + stale）。
   *
   * 返回值里**不含**任何"批量"字段（如可删除总数、全选 id 列表）——
   * 这是有意的。界面上能点到"一次清干净"的入口，用户就会那么做，
   * 而过期 ≠ 错误：一条三个月前的 pandoc 版本事实很可能仍然成立。
   */
  ipcMain.handle("cerebro:memory:curation", async () => {
    try {
      return await runtime?.call("memoryCurationList") ?? { items: [], total: 0 };
    } catch (e) {
      return { items: [], total: 0, error: (e as Error).message };
    }
  });

  /** 确认一条「仍然成立」：只刷新人工确认时间，不改事实文本。 */
  ipcMain.handle("cerebro:memory:confirm", async (_e, payload: { text: string }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("memoryConfirm",payload?.text ?? "");
  });

  /**
   * 删除一条。
   *
   * 只接受 `text`，**不接受路径** —— 路径由运行时按当前事实现查。
   * 让渲染层传路径的话，一个过期的界面状态就能让删除落到错误文件上。
   */
  ipcMain.handle("cerebro:memory:delete", async (_e, payload: { text: string }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("memoryDelete",payload?.text ?? "");
  });

  /**
   * 上下文预算的可解释状态（压缩阈值 + 重读预算）。
   *
   * 存在的理由：这两个数字原本完全不可见。换模型后压缩频率变了，
   * 用户只能觉得"这模型怎么老在压缩"，无法归因到阈值算错。
   */
  ipcMain.handle("cerebro:context:budget", async () => {
    if (!runtime) return { window: 0, compaction: null, recall: null };
    try {
      return await runtime.call("contextBudgetInfo");
    } catch (e) {
      return { window: 0, compaction: null, recall: null, error: (e as Error).message };
    }
  });
  /**
   * 压缩净收益（单次 + 趋势）。
   *
   * 单次回答"这一次值不值"，趋势回答"阈值设对没" —— 后者才是有
   * 判断价值的。只给单次的话，用户看到一次净收益为负会以为坏了，
   * 而它可能只是为换话题而手动压。
   */
  ipcMain.handle("cerebro:context:payoff", async () => {
    if (!runtime) return { last: null, trend: null, history: [], loss: null };
    try {
      return await runtime.call("compactionPayoff");
    } catch (e) {
      return { last: null, trend: null, history: [], loss: null, error: (e as Error).message };
    }
  });
  /* ─────────── L1 轻量清理（默认关闭） ─────────── */

  /**
   * 开关 L1 修剪。
   *
   * 默认开启。缓存省钱判据只写进 reason，不再挡清理。
   * 关了它，大工具结果会原样进模型。
   */
  ipcMain.handle("cerebro:context:prune", async (_e, payload: { enabled: boolean; keepRecent?: number; maxCharsPerResult?: number }) => {
    /**
     * ## 落盘 + 即时生效，两步都必须做
     *
     * 只落盘 → 本轮不生效（runtime 还是旧状态），用户点完开关看不到变化；
     * 只改 runtime → 一次 `pi:start` 就回默认，用户下次打开发现"开关自己关了"。
     *
     * 两者都做，才让"界面显示"与"实际行为"始终同源。
     *
     * 落盘在 runtime 之前：即便 runtime 未启动（例如刚打开应用还没开会话），
     * 设置也该记住，下次 start 时由 opts 恢复。
     */
    const enabled = payload?.enabled === true;
    try {
      settings = writeSettings({
        ...settings,
        sessionPruneEnabled: enabled,
        ...(typeof payload?.keepRecent === "number"
          ? { sessionPruneKeepRecent: payload.keepRecent }
          : {}),
        ...(typeof payload?.maxCharsPerResult === "number"
          ? { sessionPruneMaxChars: payload.maxCharsPerResult }
          : {}),
      });
    } catch (e) {
      /* 落盘失败仍然允许本轮生效 —— 至少这次是用户想要的行为 */
      console.warn(`[cerebro] L1 开关落盘失败：${(e as Error).message}`);
    }
    if (!runtime) return { ok: true as const, enabled };
    try {
      await runtime.call("setSessionPrune",enabled, {
        ...(typeof payload?.keepRecent === "number" ? { keepRecent: payload.keepRecent } : {}),
        ...(typeof payload?.maxCharsPerResult === "number"
          ? { maxCharsPerResult: payload.maxCharsPerResult }
          : {}),
      });
      return { ok: true as const, enabled, info: await runtime.call("sessionPruneInfo") };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * L1 的**持久化设置**（与运行时状态分开）。
   *
   * 界面开关要展示"用户的选择"，即落盘值；而 `prune:info` 的 enabled
   * 来自当前 runtime，未启动会话时恒为 false。混用会让开关在未开会话
   * 时显示关闭，用户以为设置丢了。
   */
  ipcMain.handle("cerebro:context:prune:settings", async () => ({
    enabled: settings.sessionPruneEnabled !== false,
    keepRecent: settings.sessionPruneKeepRecent ?? 5,
    maxCharsPerResult: settings.sessionPruneMaxChars ?? 1_500,
  }));

  /** L1 的可观测状态：为什么清理/为什么没清理。 */
  ipcMain.handle("cerebro:context:prune:info", async () => {
    if (!runtime) return { enabled: false, options: null, last: null, cache: { lastCacheRead: 0, msSinceLastResponse: null, ttlMs: null } };
    try {
      return await runtime.call("sessionPruneInfo");
    } catch (e) {
      return { enabled: false, options: null, last: null, cache: { lastCacheRead: 0, msSinceLastResponse: null, ttlMs: null }, error: (e as Error).message };
    }
  });

  /* ─────────── L2 阈值主动压缩 ─────────── */

  /**
   * 凭据诊断 —— 首次运行向导的唯一数据源。
   *
   * ## 为什么不能只看 runtime 有没有报错
   *
   * runtime 只有在**建会话之后**才会探测（`pi-runtime.ts:2521` 的自检），
   * 而首次运行向导要在**建会话之前**就决定弹不弹。所以这里直接读
   * 各来源的原始值做判定，不依赖 runtime 状态。
   *
   * ## 三层来源都要读
   *
   *   1. `settings.gateway` —— 设置页 / 向导保存的
   *   2. 进程环境变量 —— 用户自己 `export` 的，或应用启动时从 .env.local 灌的
   *   3. `.env.local` —— 开发者手动放的
   *
   * 只读第一层会漏掉"用户用 .env.local 已经配好了"的情况，于是每次启动
   * 都弹向导；只读环境变量又会漏掉".env.local 存在但这次没启动过"的情况。
   *
   * ## 为什么 `probe: true` 才发网络请求
   *
   * 这个 IPC 会在渲染层启动时调一次。默认不探测 —— 启动期打一次外部请求
   * 会让冷启动多等一个 RTT，而且公司内网环境可能一直超时。
   * 向导里的"测试连接"按钮显式传 `probe: true`。
   */
  ipcMain.handle(
    "cerebro:credentials:status",
    async (_e, opts?: { probe?: boolean }) => {
      const env = {
        baseUrl: process.env.CEREBRO_LLM_BASE_URL,
        apiKey: process.env.CEREBRO_LLM_API_KEY,
        model: process.env.CEREBRO_LLM_MODEL,
        providerId: process.env.CEREBRO_LLM_PROVIDER_ID,
      };
      /* .env.local 的候选顺序与 PiRuntime.projectRootForEnv 一致（见 gateway.ts 注释） */
      const fileEnv = readEnvLocalFrom(
        envLocalCandidates(
          (() => { try { return app.getAppPath(); } catch { return undefined; } })(),
          process.resourcesPath,
        ),
      );
      const { status, resolved } = judgeConfigured({
        settings: settings.gateway ?? null,
        env,
        fileEnv,
      });

      const base = {
        status,
        /** 回填表单用（**不含**完整 key，只给"已填"标记与前缀）。 */
        form: {
          baseUrl: resolved.values.baseUrl,
          model: resolved.values.model,
          providerId: resolved.values.providerId,
          api: settings.gateway?.api ?? "openai-completions",
          hasKey: !!resolved.values.apiKey,
          /** 只回前 6 位，让用户确认"是不是这把 key"，但不泄露全文。 */
          keyHint: resolved.values.apiKey ? `${resolved.values.apiKey.slice(0, 6)}…` : "",
          sources: resolved.sources,
          mixed: resolved.mixed,
          /**
           * 本机端点（Ollama / LM Studio / vLLM）。界面据此把 API Key 标成"可填占位"，
           * 而不是让人卡在"我没有 Key"上放弃。
           */
          isLocal: isLocalEndpoint(resolved.values.baseUrl),
        },
        /** 设置文件路径，界面上可"在 Finder 中显示"。 */
        /* 设置文件路径：界面上"在 Finder 中显示"用。取值方式与 settings-store 的 FILE 一致 */
        settingsPath: path.join(app.getPath("userData"), "cerebro-settings.json"),
      };

      if (!opts?.probe || status.kind !== "ok") return base;

      /* 只在不缺项时探测；缺项时探测结果没有信息量 */
      const probe = await probeGateway({
        baseUrl: resolved.values.baseUrl,
        apiKey: resolved.values.apiKey,
        model: resolved.values.model,
        providerId: resolved.values.providerId,
        api: (settings.gateway?.api ?? "openai-completions"),
      });
      return {
        ...base,
        status: judgeProbe({
          ok: probe.ok,
          httpStatus: probe.status ?? undefined,
          detail: probe.detail ?? probe.message,
        }),
        probe,
      };
    },
  );

  /**
   * 设置 L2 阈值（1..100，0 = 关闭）。
   *
   * 与 L1 开关同样两步：先落盘（重启后不丢），再改运行时（本轮生效）。
   * 只做其中一步都会产生"界面显示的值与实际行为不一致"。
   */
  ipcMain.handle("cerebro:context:proactive", async (_e, payload: { pct: number }) => {
    const pct = typeof payload?.pct === "number" && Number.isFinite(payload.pct)
      ? Math.max(0, Math.min(100, Math.round(payload.pct)))
      : 80;
    try {
      settings = writeSettings({ ...settings, proactiveCompactPct: pct });
    } catch (e) {
      console.warn(`[cerebro] L2 阈值落盘失败：${(e as Error).message}`);
    }
    if (!runtime) return { ok: true as const, pct };
    try {
      return { ok: true as const, pct: await runtime.call("setProactiveCompactThreshold",pct), info: await runtime.call("proactiveCompactInfo") };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** L2 的可观测状态：当前阈值 + 最近一次判定的完整理由。 */
  ipcMain.handle("cerebro:context:proactive:info", async () => {
    const fallback = {
      thresholdPct: settings.proactiveCompactPct ?? 80,
      last: null,
      lastCompactAt: null,
      running: false,
    };
    if (!runtime) return fallback;
    try {
      return { ...(await runtime.call<Record<string, unknown>>("proactiveCompactInfo")), running: true };
    } catch (e) {
      return { ...fallback, error: (e as Error).message };
    }
  });

  /**
   * 注入"本轮开始前闲置了多久"（毫秒），仅用于验证缓存过期降档。
   *
   * 真等一小时没法测；直接读内部字段又要开调试后门。这里把它做成
   * 一个明确的语义化入口：`null` 恢复真实计时。
   */
  ipcMain.handle("cerebro:context:proactive:idle", async (_e, payload: { ms: number | null }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    try {
      await runtime.call("setIdleBeforeTurn", typeof payload?.ms === "number" ? payload.ms : null);
      return { ok: true as const, info: await runtime.call("proactiveCompactInfo") };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });



  /* ─────────── 技能沉淀（对话里的做法 → 可复用的 /技能） ─────────── */

  /* ─────────── 技能飞轮（ADR-0013 P1）：库容治理 + 归档/复活 ─────────── */
  ipcMain.handle("cerebro:skill:flywheel", async (_e, payload: { skillsRoot?: string }) => {
    try {
      const root = payload?.skillsRoot || await runtime?.call("skillsRootPublic") || "";
      if (!root) return { ok: false as const, error: "运行时未启动" };
      const st = flywheelState(root);
      const usage = (await runtime?.call<{ candidates: unknown[]; usages: unknown[]; summary: string }>("skillUsageInfo") ?? { candidates: [], usages: [], summary: "" });
      return {
        ok: true as const,
        total: st.total,
        budget: st.budget,
        domainCounts: st.domainCounts,
        archived: listArchived(root).map((x) => ({ name: x.name, dirPath: x.dirPath, archivedAt: x.archivedAt })),
        candidates: usage.candidates,
        summary: usage.summary,
      };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });
  ipcMain.handle("cerebro:skill:archive", async (_e, payload: { name: string }) => {
    try {
      const root = await runtime?.call<string>("skillsRootPublic");
      if (!root) return { ok: false as const, error: "运行时未启动" };
      const dest = archiveSkillDir(root, String(payload.name));
      if (!dest) return { ok: false as const, error: "技能不存在或已归档" };
      void await runtime?.call("reloadSkills");
      return { ok: true as const, dest };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });
  ipcMain.handle("cerebro:skill:revive", async (_e, payload: { dirPath: string }) => {
    try {
      const root = await runtime?.call<string>("skillsRootPublic");
      if (!root) return { ok: false as const, error: "运行时未启动" };
      const r = reviveSkill(root, String(payload.dirPath));
      if (r.ok) void await runtime?.call("reloadSkills");
      return r;
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  ipcMain.handle("cerebro:skill:create", async (_e, payload: { name: string; description: string }) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("createSkill",payload.name, payload.description ?? "");
  });

  /**
   * 确认技能草案。
   *
   * 未确认只丢弃。确认后的更新仍返回待审查正文，不在这里覆盖已有技能。
   */
  ipcMain.handle("cerebro:skill:confirm-draft", async (_e, confirmed: boolean) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("confirmSkillDraft",confirmed === true);
  });

  /**
   * 执行用户自己敲的 shell 命令（输入框 `!` 前缀）。
   *
   * 注意：**不**经过信任级别的模型侧阻断 —— 这是用户的知情操作，
   * 不是模型自主决定。边界仍由 cwd（会话目录）+ 超时保证。
   */
  /**
   * 右侧栏终端。
   *
   * 一条交互式 shell，工作目录锁在当前工作区。不是另一套审批通道：
   * 用户在栏里自己敲的命令，结果只画在这一栏，不进模型上下文。
   * 关掉标签就杀掉进程，不留后台 shell。
   */
  const panelTerms = new Map<number, { child: ChildProcessWithoutNullStreams; cwd: string }>();
  ipcMain.handle("cerebro:panel-terminal:start", (e) => {
    const workspace = runtime?.workspace;
    if (!workspace) return { ok: false as const, error: "还没有工作区，终端无法启动" };
    const id = e.sender.id;
    const prev = panelTerms.get(id);
    if (prev && prev.child.exitCode === null && !prev.child.killed) {
      return { ok: true as const, cwd: prev.cwd, reused: true };
    }
    const shellBin = process.env.SHELL || "/bin/zsh";
    const child = spawn(shellBin, ["-il"], {
      cwd: workspace,
      env: { ...process.env, TERM: "xterm-256color" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const send = (stream: "out" | "err", chunk: Buffer) => {
      if (e.sender.isDestroyed()) return;
      e.sender.send("cerebro:panel-terminal:data", { stream, text: chunk.toString("utf8") });
    };
    child.stdout.on("data", (chunk: Buffer) => send("out", chunk));
    child.stderr.on("data", (chunk: Buffer) => send("err", chunk));
    child.on("exit", (code) => {
      panelTerms.delete(id);
      if (!e.sender.isDestroyed()) {
        e.sender.send("cerebro:panel-terminal:exit", { code });
      }
    });
    panelTerms.set(id, { child, cwd: workspace });
    return { ok: true as const, cwd: workspace, reused: false };
  });
  ipcMain.handle("cerebro:panel-terminal:write", (e, text: string) => {
    const term = panelTerms.get(e.sender.id);
    if (!term || term.child.killed || term.child.stdin.destroyed) {
      return { ok: false as const, error: "终端还没启动" };
    }
    term.child.stdin.write(String(text ?? ""));
    return { ok: true as const };
  });
  ipcMain.handle("cerebro:panel-terminal:stop", (e) => {
    const term = panelTerms.get(e.sender.id);
    if (term) {
      term.child.kill("SIGTERM");
      panelTerms.delete(e.sender.id);
    }
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:shell", async (e, command: string, opts?: { noEscalate?: boolean }) => {
    if (!isAppWindowSender(e)) return { ok: false as const, error: "调用来源不被信任" };
    try {
      /**
       * `opts` 只透传 `noEscalate`，不透传整个对象。
       *
       * 渲染层能构造任意字段，而 `excludeFromContext` 之类会改变**是否进
       * 模型上下文**的语义。逐个白名单传递，避免将来新增选项时被前端
       * 顺手改掉一个本不该由它决定的开关。
       */
      return { ok: true as const, ...(await runtime?.call<Record<string, unknown>>("runShell", command, { noEscalate: opts?.noEscalate === true })) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /* ─────────── 后台任务（长命令不阻塞对话） ─────────── */

  /**
   * 后台执行命令。
   *
   * 与 `cerebro:shell` 的区别只有一个：**不等待**。`!` 前缀默认仍走同步
   * （用户敲 `!ls` 期待立刻看到结果），只有明确的"后台"意图才走这里。
   */
  ipcMain.handle("cerebro:bg-start", async (e, command: string) => {
    if (!isAppWindowSender(e)) return { ok: false as const, error: "调用来源不被信任" };
    try {
      const r = await runtime?.call<{ ok: boolean; error?: string; task?: unknown }>("startBackgroundTask", command);
      if (!r) return { ok: false as const, error: "Pi Runtime 未启动" };
      if (!r.ok) return { ok: false as const, error: r.error };
      /* 任务面板增量推送：启动也算状态变更（面板出现新行）。 */
      win?.webContents.send("tasks:updated");
      return { ok: true as const, task: r.task };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 任务列表（`running` 只返回运行中，胶囊用）。 */
  ipcMain.handle("cerebro:bg-list", async (_e, onlyRunning?: boolean) => {
    const all = (await runtime?.call("backgroundTasks") as Array<{ status: string }>) ?? [];
    return onlyRunning ? all.filter((t: { status: string }) => t.status === "running") : all;
  });

  ipcMain.handle("cerebro:bg-cancel", async (_e, id: string) => {
    const ok = ((await runtime?.call("cancelBackgroundTask", id)) as boolean) ?? false;
    if (ok) win?.webContents.send("tasks:updated");
    return { ok };
  });

  /** 续跑被重启中断的任务（原命令 + 原目录，retriedOf 串链）。 */
  ipcMain.handle("cerebro:bg-retry", async (e, id: string) => {
    if (!isAppWindowSender(e)) return { ok: false as const, error: "调用来源不被信任" };
    try {
      const r = await runtime?.call<{ ok: boolean; error?: string; task?: unknown }>("retryBackgroundTask", id);
      if (!r) return { ok: false as const, error: "Pi Runtime 未启动" };
      if (!r.ok) return { ok: false as const, error: r.error };
      win?.webContents.send("tasks:updated");
      return { ok: true as const, task: r.task };
    } catch (err) {
      return { ok: false as const, error: (err as Error).message };
    }
  });

  ipcMain.handle("cerebro:bg-log", async (_e, id: string) =>
    (await runtime?.call("readBackgroundLog", id)) ?? { ok: false, content: "", truncated: false },
  );

  /* ─────────── 多 Agent 协作 ─────────── */

  /**
   * 跑一次多 Agent 协作。
   *
   * 失败一律返回 `ok:false` + 原因，不抛到 renderer ——
   * 多 agent 的失败模式很多（主管计划非法、worker 超时、预算用尽），
   * 每一种都要能在对话里说清，而不是被当成"程序崩了"。
   */
  ipcMain.handle("cerebro:multi-agent", async (_e, req: {
    goal: string;
    topology?: "supervisor" | "peer" | "pipeline" | null;
    workerCount?: number;
    budgetMs?: number;
    explicitlyRequested?: boolean;
  }) => {
    if (!runtime) {
      return { ok: false, summary: "", topology: null, details: [], unfinished: [], messageCount: 0, error: "Pi Runtime 未启动" };
    }
    try {
      return await runtime.call("runMultiAgentTask", req);
    } catch (e) {
      return {
        ok: false, summary: "", topology: null, details: [], unfinished: [], messageCount: 0,
        error: (e as Error).message,
      };
    }
  });

  /**
   * 选文件（附件）。返回绝对路径数组。
   *
   * 为什么用主进程 dialog 而不是 renderer 的 `<input type="file">`：
   * 后者拿到的是 File 对象，路径要靠非标准的 `file.path`，
   * 而且拿不到会话目录外的文件（安全策略会拦）。主进程 dialog 一步到位。
   */
  ipcMain.handle("cerebro:choose-files", async (): Promise<string[]> => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const r = await dialog.showOpenDialog(win, {
      title: "选择要附加的文件",
      properties: ["openFile", "multiSelections"],
    });
    return r.canceled ? [] : r.filePaths;
  });

  /**
   * 把粘贴的图片写进 userData 下的 paste 目录，返回真实路径。
   *
   * ## 为什么必须走主进程落盘
   *
   * 渲染进程里从剪贴板拿到的图片只是一个 Blob，**没有文件路径**。
   * 而模型工具（read）只认路径，路径守卫也按路径判断 —— 不落盘的话
   * 这张图对模型等于不存在。
   *
   * 不写进会话工作目录：那是用户的项目，不该被我们的临时截图污染。
   * 写进 userData 既隔离又便于统一清理。
   *
   * ## 为什么要校验文件名
   *
   * `name` 来自渲染进程。虽然是我们自己生成的（`paste-<时间戳>.<ext>`），
   * 但 IPC 边界不能信任任何输入 —— 一个 `../../` 就能写到目录外。
   * 只接受"纯文件名 + 白名单扩展名"，其余一律拒绝。
   */
  ipcMain.handle(
    "cerebro:save-pasted-image",
    async (_e, name: string, bytes: Uint8Array): Promise<{ ok: boolean; path?: string; error?: string }> => {
      try {
        if (typeof name !== "string" || !name) {
          return { ok: false, error: "文件名无效" };
        }
        /**
         * 只接受 `paste-数字[-数字].扩展名`。
         *
         * 用白名单正则而不是"剔除 .."，因为剔除类的写法总有漏（`..`、
         * 编码、绝对路径、盘符）。只允许我们自己生成的形态最省心。
         */
        if (!/^paste-\d+(-\d+)?\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) {
          return { ok: false, error: `文件名不合法：${name}` };
        }
        if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
          return { ok: false, error: "图片内容为空" };
        }
        /**
         * 上限 8MB（与前端 5MB 有意不同）。
         *
         * 前端拦的是"用户体验上的合理上限"，这里是**最后一道**防线：
         * 渲染进程被绕过时（比如开发者工具里手调 IPC），不能让它往
         * 磁盘写任意大文件。
         */
        if (bytes.byteLength > 8 * 1024 * 1024) {
          return { ok: false, error: "图片超过 8MB" };
        }

        const dir = path.join(app.getPath("userData"), "paste");
        await fs.promises.mkdir(dir, { recursive: true });
        const full = path.join(dir, name);
        /**
         * 再校验一次最终路径确实在目录内。
         *
         * 正则已经挡住了 `..`，但多一道是廉价的 —— 万一以后有人放宽
         * 了正则，这一道还能兜住。
         */
        const resolved = path.resolve(full);
        if (!resolved.startsWith(path.resolve(dir) + path.sep)) {
          return { ok: false, error: "目标路径越界" };
        }

        await fs.promises.writeFile(resolved, Buffer.from(bytes));
        return { ok: true, path: resolved };
      } catch (err) {
        return { ok: false, error: `保存图片失败：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  );

  /**
   * 回传审批决定。
   *
   * 返回 false 表示该 id 已失效（已决定、或用户重复点击）——
   * 让 UI 能区分"决定了"和"点晚了"，而不是静默吞掉。
   */
  ipcMain.handle("cerebro:approve", async (e, id: string, decision: "allow" | "always" | "deny", conversationId?: string) => {
    /* 安全加固 M1：审批决定只能来自本应用窗口，内嵌网页/utilityProcess 不得调用 */
    if (!isAppWindowSender(e)) return { ok: false, error: "调用来源不被信任" };
    /*
     * 点审批卡的瞬间可能正处在新建会话的 init 窗口期（runtime 为 null）。
     * 不等就直接回 false，界面表现为「点了允许没反应」，卡还挂着。
     *
     * 带 conversationId 时必须打到那条会话，不能打当前正在看的。
     * 共享宿主里切走不一定进 parked，只打 runtime 会把允许点到别的会话上。
     */
    const targetId = String(conversationId ?? "").trim();
    const target = targetId ? runtimeForConversation(targetId) : null;
    /*
     * 带了会话 id 却找不到，不能落到当前画面。
     * 落过去会把后台那张卡点在正在看的会话上，文件在没批准的那边落地。
     */
    if (targetId && !target) return { ok: false, error: "这条会话还没启动" };
    if (!target) await waitForRuntime(30_000);
    const rt = target ?? runtime;
    if (!rt) return { ok: false };
    const applied = (await rt.call("resolveApproval", id, decision)) ?? false;
    return { ok: applied };
  });

  /** 当前待审批列表（重开窗口后能恢复审批卡，避免模型永远挂着）。 */
  ipcMain.handle("cerebro:pending-approvals", async (_e, conversationId?: string) => {
    const targetId = String(conversationId ?? "").trim();
    const target = targetId ? runtimeForConversation(targetId) : null;
    if (targetId && !target) return [];
    if (!target) await waitForRuntime(30_000);
    const rt = target ?? runtime;
    return (await rt?.call("pendingApprovalList")) ?? [];
  });

  /** 收件箱快照：全部会话的待决审批指针（设计方案 P1）。 */
  ipcMain.handle("cerebro:inbox:list", () => approvalInbox.list());

  /**
   * 收件箱「全部拒绝」：逐条转发到各卡所在的会话，走 resolveApproval
   * 单一决策路径（审计在 resolveApproval 内部逐条留痕）。
   * 这里只做转发编排，不聚合结果、不允许——allow-all 连 RPC 面都不留。
   */
  ipcMain.handle("cerebro:inbox:deny-all", async (_e, conversationId: string) => {
    const convId = String(conversationId ?? "").trim();
    if (!convId) return { results: [] };
    const target = runtimeForConversation(convId);
    if (!target) {
      /* 会话没起来：登记表里的卡已经是幽灵（宿主不在了卡必然死了），清掉。 */
      approvalInbox.removeConversation(convId);
      return { results: [] };
    }
    const results = await approvalInbox.denyAll(convId, async (_c, id) => {
      const applied = (await target.call("resolveApproval", id, "deny")) ?? false;
      return Boolean(applied);
    });
    return { results };
  });

  /* ─────────── 任务面板（多会话治理 P2） ─────────── */

  /**
   * 跨会话任务快照：全部存活会话（含停放）的后台任务 + 忙态 + 待决审批数。
   *
   * 推送（bg-tasks-changed → tasks:updated）只当"该刷新了"的信号，
   * 状态本体永远从这里拉——推送不带数据，快照是唯一状态源。
   * 单会话取数失败不毁整张快照：那条会话按空任务呈现（停放的宿主
   * 可能正好在忙别的），面板宁可少一行也不能整页报错。
   */
  ipcMain.handle("cerebro:tasks:snapshot", async () => {
    const waitingByConv = new Map<string, number>();
    for (const e of approvalInbox.list()) {
      waitingByConv.set(e.convId, (waitingByConv.get(e.convId) ?? 0) + 1);
    }
    const inputs = await Promise.all(
      allConversationIds().map(async (convId) => {
        const rt = runtimeForConversation(convId);
        if (!rt) return null;
        let tasks: BackgroundTask[] = [];
        let busy = false;
        try {
          tasks = ((await rt.call("backgroundTasks")) as BackgroundTask[]) ?? [];
        } catch { /* 该会话取不到就按空呈现 */ }
        try {
          busy = ((await rt.call("sessionBusy")) as boolean) ?? false;
        } catch { /* 忙态取不到按空闲 */ }
        return {
          convId,
          busy,
          waitingApprovals: waitingByConv.get(convId) ?? 0,
          tasks,
        };
      }),
    );
    return buildTaskSnapshot(inputs.filter((x): x is NonNullable<typeof x> => x != null));
  });

  /**
   * 停止一个后台任务：按会话路由（任务可能属于停放中的会话），
   * 复用现有 cancelBackgroundTask——不新造 kill 语义。
   */
  ipcMain.handle("cerebro:tasks:cancel", async (_e, conversationId: string, id: string) => {
    const convId = String(conversationId ?? "").trim();
    const taskId = String(id ?? "").trim();
    if (!convId || !taskId) return { ok: false, error: "参数缺失" };
    const target = runtimeForConversation(convId);
    if (!target) return { ok: false, error: "会话不存在或已关闭" };
    const ok = ((await target.call("cancelBackgroundTask", taskId)) as boolean) ?? false;
    if (ok) win?.webContents.send("tasks:updated");
    return { ok };
  });

  /**
   * /worktree <分支>：一条命令派生隔离工作区（设计方案 P3 / A6）。
   *
   * 只做两件事：`git worktree add .worktrees/<分支> -b <分支>`（复用
   * worker 隔离的 createWorktree，参数化执行无 shell 拼接）+ 返回路径。
   * **新建会话并绑定 cwd 由渲染层的 start({ cwd }) 完成**——这里是
   * "加一个工作区"，不动任何现有会话（原会话不 park 不 kill）。
   * 非会话外路径：产物固定落仓库内 .worktrees/，用户找得到也清得掉。
   */
  ipcMain.handle("cerebro:worktree:create", async (e, branch: string) => {
    if (!isAppWindowSender(e)) return { ok: false as const, error: "调用来源不被信任" };
    const name = String(branch ?? "").trim();
    if (!name) return { ok: false as const, error: "用法：/worktree <分支名>" };
    if (name.includes("..") || name.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) {
      return { ok: false as const, error: "分支名只允许字母、数字、. _ / -，且不以 - 或 . 开头" };
    }
    const ws = runtime?.workspace ?? "";
    const repoRoot = workspaceRegistry.repoRootOf(ws);
    if (!repoRoot) {
      return { ok: false as const, error: "当前会话不在 git 仓库内，无法派生 worktree" };
    }
    const wtPath = path.join(repoRoot, ".worktrees", name);
    const r = createWorktree({ name, branch: name, path: wtPath }, repoRoot);
    if (!r.ok) return { ok: false as const, error: r.error ?? "创建 worktree 失败" };
    return { ok: true as const, path: r.path, branch: name, repoRoot };
  });

  /**
   * 多会话状态点的测试出口：只弹审批卡，不执行命令。
   * 非测试环境直接拒绝，避免外部随意把会话停在待确认。
   */
  ipcMain.handle("cerebro:e2e-hold-approval", async (_e, command: string, conversationId?: string) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    const targetId = String(conversationId ?? "").trim();
    const target = targetId ? runtimeForConversation(targetId) : null;
    if (targetId && !target) return { ok: false as const, error: "这条会话还没启动" };
    if (target) {
      return { ok: true as const, ...(await target.call<Record<string, unknown>>("holdApproval", String(command ?? ""))) };
    }
    /**
     * 新建会话的窗口期：createRuntime 还在 await，runtime 仍是 null。
     * 等它落地（最多 30s）再弹卡，否则门禁与真实调用都会在这个几百 ms
     * 的缝隙里读到「运行时未启动」。
     */
    const ready = await waitForRuntime(30_000);
    if (!ready || !runtime) return { ok: false as const, error: "运行时未启动" };
    return { ok: true as const, ...(await runtime.call<Record<string, unknown>>("holdApproval", String(command ?? ""))) };
  });

  /**
   * 门禁专用：走真实审批卡，等用户点完再回判定。
   * 与 e2e-gate 不同：那个在弹卡前就返回 pending，证明不了签发。
   */
  ipcMain.handle("cerebro:e2e-hold-exec", async (_e, command: string, conversationId?: string) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    const targetId = String(conversationId ?? "").trim();
    const target = targetId ? runtimeForConversation(targetId) : runtime;
    if (!target) return { ok: false as const, error: "这条会话还没启动" };
    const out = await target.call<Record<string, unknown>>("holdApprovalExec", String(command ?? ""));
    return { ok: true as const, ...out };
  });

  ipcMain.handle(
    "cerebro:e2e-gate-await",
    async (_e, req: { tool: string; args: unknown }) => {
      if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, reason: "非测试环境" };
      if (!runtime) return { ok: false as const, reason: "运行时未启动" };
      try {
        const r = await runtime.call<Record<string, unknown>>("__debugGateAwait", req.tool, req.args);
        return { ok: true as const, ...r, mandates: await runtime.call("__debugMandateCount") };
      } catch (e) {
        return { ok: false as const, reason: (e as Error).message };
      }
    },
  );

  /**
   * 门禁专用：把当前 runtime 标成「真在跑」，用来验证放宽审批判定之后
   * 42e5d91 的 Script aborted 保护仍在（真跑时新建会话只能只读）。
   */
  ipcMain.handle("cerebro:e2e-crash-host", () => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    const host = runtime ?? [...parked.values()][0] ?? null;
    if (!host) return { ok: false as const, error: "没有活会话" };
    host.crashHost();
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:e2e-host-count", () => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    return {
      ok: true as const,
      sessions: sessionHosts.size,
      shared: sharedSessionProc != null,
    };
  });

  ipcMain.handle("cerebro:e2e-append-user", async (_e, text: string) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("__debugAppendUser", String(text ?? ""));
  });

  ipcMain.handle("cerebro:e2e-hold-execution", async (_e, on: boolean) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    await runtime.call("__debugHoldExecution",Boolean(on));
    return { ok: true as const };
  });

  /**
   * 只给可见演示用：发出一张真实技能确认卡。
   * 不绕过确认，也不绕过写入前的结构/质量/安全三关。
   */
  /**
   * 专家成长的测试出口：写一份技能，再走和线上相同的挂载。
   * 非测试环境直接拒绝，避免外部随意改专家名单。
   */
  ipcMain.handle("cerebro:e2e-bind-skill", async (_e, name: string) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("debugBindSkill",String(name ?? ""));
  });

  ipcMain.handle("cerebro:e2e-seed-skill-draft", async (_e, input: {
    task?: string;
    steps?: string[];
    priorSuccesses?: number;
    corrected?: boolean;
  }) => {
    if (process.env.CEREBRO_E2E !== "1") return { ok: false as const, error: "非测试环境" };
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("__debugSeedSkillDraft",{
      task: String(input?.task ?? ""),
      steps: Array.isArray(input?.steps) ? input.steps.map(String) : [],
      priorSuccesses: Number(input?.priorSuccesses ?? 0),
      corrected: Boolean(input?.corrected),
    });
  });

  /** MCP 服务器清单（读真实 mcp.json，逐项校验）。 */
  ipcMain.handle("cerebro:mcp", async () => await runtime?.call("listMcpServers") ?? []);

  /** 增/删 MCP 服务器（只改 mcpServers 键，其余字段保留）。 */
  ipcMain.handle("cerebro:mcp:save", async (_e, name: string, cfg: unknown | null) => {
    try {
      return await runtime?.call("upsertMcpServer",name, cfg) ?? { ok: false as const, error: "运行时未启动" };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** mcp.json 的绝对路径（UI 上给"在 Finder 中显示"用）。 */
  ipcMain.handle("cerebro:mcp:path", async () => await runtime?.call("mcpConfigPath") ?? "");

  /* ───────── 安装：审查 → 探活 → 写配置（真实执行，不是占位） ───────── */

  /** 安装前静态审查（不落盘、不执行，纯分析）。 */
  ipcMain.handle("cerebro:install:audit", async (_e, req: {
    kind: "npm-package" | "local-script" | "skill";
    name: string; scriptPath?: string; packageSpec?: string;
  }) => {
    try {
      return await runtime?.call("auditInstall", req) ?? { verdict: "blocked" as const, findings: [], capabilities: { network: [], filesystem: false, shell: false, credentials: false }, secureCredStore: false };
    } catch (e) {
      return { verdict: "blocked" as const, findings: [{ rule: "internal", severity: "block" as const, message: (e as Error).message }], capabilities: { network: [], filesystem: false, shell: false, credentials: false }, secureCredStore: false };
    }
  });

  /** 安装 MCP 服务器（含 npx 预热、真实握手探活、写 mcp.json）。 */
  ipcMain.handle("cerebro:mcp:install", async (e, req: {
    name: string;
    source: "npx" | "script";
    packageSpec?: string;
    scriptPath?: string;
    args?: string[];
    description?: string;
    requiredEnv?: string[];
    confirmed?: boolean;
    skipDryRun?: boolean;
    trust?: "partial" | "full";
  }) => {
    if (!isAppWindowSender(e)) return { ok: false, error: "调用来源不被信任" };
    try {
      return await runtime?.call("installMcpServer", req) ?? { ok: false, error: "运行时未启动" };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  /** 卸载 MCP 服务器（配置 + 凭据一起清）。 */
  ipcMain.handle("cerebro:mcp:uninstall", async (_e, name: string) => {
    try {
      return await runtime?.call("uninstallMcpServer",name) ?? { ok: false, removedConfig: false, removedSecrets: 0 };
    } catch (e) {
      return { ok: false, removedConfig: false, removedSecrets: 0, error: (e as Error).message };
    }
  });

  /** 只探活不安装（用户想先看看这个服务器能给什么工具）。 */
  ipcMain.handle("cerebro:mcp:probe", async (_e, req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[];
  }) => {
    try {
      return await runtime?.call("probeMcp", req) ?? { ok: false, tools: [], error: "运行时未启动" };
    } catch (e) {
      return { ok: false, tools: [], error: (e as Error).message, stage: "spawn" as const };
    }
  });

  /** 权限预演：真的跑一遍并记录它碰了什么（不落盘、不装）。 */
  ipcMain.handle("cerebro:mcp:dryrun", async (_e, req: {
    source: "npx" | "script"; packageSpec?: string; scriptPath?: string; args?: string[];
    owner?: string; requiredEnv?: string[]; timeoutMs?: number;
  }) => {
    try {
      return await runtime?.call("dryRunInstall", req) ?? { ok: false, started: false, accesses: [], divergence: { sensitivePaths: [], internalHosts: [], spawned: [] }, exitCode: null, stderrTail: "", elapsedMs: 0, error: "运行时未启动" };
    } catch (e) {
      return { ok: false, started: false, accesses: [], divergence: { sensitivePaths: [], internalHosts: [], spawned: [] }, exitCode: null, stderrTail: "", elapsedMs: 0, error: (e as Error).message };
    }
  });

  /** 凭据摘要（不含明文）。 */
  ipcMain.handle("cerebro:secrets", async (_e, owner?: string) => await runtime?.call("listToolSecrets",owner) ?? []);

  /** 写/删一个工具凭据。 */
  ipcMain.handle("cerebro:secrets:set", async (e, p: { owner: string; key: string; value: string }) => {
    if (!isAppWindowSender(e)) return { ok: false, error: "调用来源不被信任" };
    try {
      return await runtime?.call("setToolSecret",p) ?? { ok: false, error: "运行时未启动" };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  /** 凭据库是否接了系统钥匙串（false 时 UI 要提示降级）。 */
  ipcMain.handle("cerebro:secrets:secure", async () => await runtime?.call("credentialStoreSecure") ?? false);

  /** 安装技能（三种来源同一套审查）。 */
  ipcMain.handle("cerebro:skill:install", async (e, req: {
    source: "generated" | "directory" | "git"; name: string;
    markdown?: string; directory?: string; repoUrl?: string; relPath?: string;
    confirmed?: boolean; trust?: "partial" | "full";
  }) => {
    if (!isAppWindowSender(e)) return { ok: false, error: "调用来源不被信任" };
    try {
      return await runtime?.call("installSkillFrom", req) ?? { ok: false, error: "运行时未启动" };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  /** 扫描技能仓库（克隆 → 找技能 → 逐个审查，不安装）。 */
  ipcMain.handle("cerebro:skill:scan", async (_e, repoUrl: string) => {
    try {
      return await runtime?.call("scanSkillRepo", repoUrl) ?? { ok: false, error: "运行时未启动", skills: [] };
    } catch (e) {
      return { ok: false, error: (e as Error).message, skills: [] };
    }
  });

  /** 页面嵌不进去时的备用截图。只接受回环地址。 */
  ipcMain.handle("cerebro:preview:shot", async (_e, raw: string) => {
    let target: URL;
    try { target = new URL(String(raw ?? "")); }
    catch { return { ok: false as const, error: "地址不合法" }; }
    const host = target.hostname.toLowerCase();
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host) || !target.port) {
      return { ok: false as const, error: "只截本机页面" };
    }
    const hidden = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    try {
      await Promise.race([
        hidden.loadURL(target.toString()),
        new Promise((_, reject) => setTimeout(() => reject(new Error("页面截图超时")), 8000)),
      ]);
      const image = await hidden.webContents.capturePage();
      return { ok: true as const, dataUrl: image.toDataURL() };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    } finally {
      if (!hidden.isDestroyed()) hidden.destroy();
    }
  });

  /** 卸载技能。 */
  ipcMain.handle("cerebro:skill:uninstall", async (_e, name: string, file?: string) => {
    try {
      return await runtime?.call("uninstallSkill", name, file) ?? { ok: false, error: "运行时未启动" };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  /** 可用模型 + 凭据状态。 */
  ipcMain.handle("pi:models", async (): Promise<ModelSnapshot[]> => (await runtime?.call<ModelSnapshot[]>("listModels")) ?? []);

  /** 磁盘上真实存在的会话目录。 */
  ipcMain.handle("cerebro:conversations", async (): Promise<ConversationSnapshot[]> => {
    const rt = anyLiveRuntime();
    /**
     * 新建会话的窗口期：旧宿主已 park、新宿主还在 init，runtime 为 null。
     * 这时列表不能空：前端「切出另一条会话」靠这份列表判断 active 变化
     * （status-e2e 实测），空列表会把切换判失败。
     * 顺序：当前 runtime → 任一活着的 parked 宿主 → 上一份缓存（清 active）。
     */
    if (!rt) {
      const base = lastConversations.map((c) => ({ ...c, active: false }));
      /* 窗口期也要如实回答「现在正在切到哪条」，否则前端读不到新会话。 */
      const pendingId = pendingStartKey
        ? (pendingStartKey.includes("::") ? pendingStartKey.split("::").pop()! : pendingStartKey)
        : "";
      if (!pendingId) return base;
      const hit = base.find((c) => c.id === pendingId);
      if (hit) return base.map((c) => ({ ...c, active: c.id === pendingId }));
      return [...base, {
        id: pendingId,
        path: "",
        files: 0,
        updatedAt: new Date().toISOString(),
        active: true,
        title: "",
        preview: "",
        titleCustom: false,
      }];
    }
    /**
     * ADR-0017：listConversations 在宿主里跑，宿主只知道**自己**是哪条会话，
     * 于是 active 恒为本宿主的那条。主进程可能正在看另一条（停放中的代理
     * 返回的列表里，正在看的会话 active=false，侧栏高亮与横幅全错）。
     * 这里按主进程「当前正在看」重算 active，宿主只负责目录与元数据。
     */
    const list = (await rt.call<ConversationSnapshot[]>("listConversations")) ?? [];
    /**
     * "正在看哪条"要以**挂起的 start 目标**为准。
     *
     * createRuntime 是 await 的：新宿主 init 期间 runtime 还是 null，此时
     * 查询进来只能走缓存（缓存里没有新会话）。用 pendingStart 记住这个
     * 过渡目标，扫描结果与补项都按它算 active —— 前端那一刻问"现在是谁"，
     * 答案必须是刚切过去的那条，而不是上一拍缓存。
     */
    const viewingKey = runtime?.conversationKey() ?? pendingStartKey ?? "";
    const viewingId = viewingKey.includes("::") ? viewingKey.split("::").pop()! : viewingKey;
    const tagged = list.map((c) => ({ ...c, active: Boolean(viewingId) && c.id === viewingId }));
    /**
     * 刚建好的会话可能还没被宿主扫进列表（目录刚 mkdir、readdir 早了一拍）。
     * 正在看的会话必须在列表里 —— 否则前端 `find(c => c.active)` 得到
     * undefined，会把「新建成功」判成「没切出去」（status-e2e 实测）。
     * 缺失就补一条最小记录，元数据等下一拍宿主扫描再补全。
     */
    if (viewingId && !tagged.some((c) => c.id === viewingId)) {
      tagged.push({
        id: viewingId,
        path: runtime?.workspace ?? "",
        files: 0,
        updatedAt: new Date().toISOString(),
        active: true,
        title: "",
        preview: "",
        titleCustom: false,
        /* 刚建的会话还没有 activity 标记文件 = 空闲，不传该字段 */
      });
    }
    if (tagged.length > 0) lastConversations = tagged;
    return tagged;
  });

  /* ─────────── 项目（Project） ─────────── */

  /**
   * 项目清单（含每个项目的会话数）。
   *
   * 会话计数由主进程算：渲染层拿到的 conversations 已被截断/过滤过，
   * 用它数会得到"项目显示 3 个、展开只有 1 个"。
   */
  ipcMain.handle("cerebro:projects", async () => await runtime?.call("listProjects") ?? []);

  /**
   * 建项目 —— 真的建目录（`_projects/{id}/_conversations`），
   * 不然第一次在里面建会话时文件工具会因为目录不存在而失败。
   */
  ipcMain.handle(
    "cerebro:projects:create",
    async (_e, input: { name?: string; id?: string; linkedDirs?: string[] }) => {
      if (!runtime) return { ok: false as const, error: "运行时未启动" };
      return await runtime.call("createProject",input ?? {});
    },
  );

  ipcMain.handle(
    "cerebro:projects:update",
    async (_e, id: string, patch: { name?: string; linkedDirs?: string[] }) => {
      if (!runtime) return { ok: false as const, error: "运行时未启动" };
      return await runtime.call("updateProject",id, patch ?? {});
    },
  );

  /**
   * 删项目：**只删记录不删目录**。目录里是用户真实产物，
   * 删记录可逆，删目录不可逆 —— 清磁盘走工作区页的清理入口。
   */
  ipcMain.handle("cerebro:projects:delete", async (_e, id: string) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("deleteProject",id);
  });

  /** 在项目下新建会话（只建目录，切换走 pi:start）。 */
  ipcMain.handle("cerebro:projects:new-conversation", async (_e, projectId: string) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("createConversationInProject",projectId);
  });

  ipcMain.handle("cerebro:projects:memory", async (_e, projectId: string) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动", text: "", path: "" };
    return {
      ok: true as const,
      text: await runtime.call("readProjectMemory",projectId),
      path: await runtime.call("projectMemoryPath",projectId),
    };
  });

  ipcMain.handle("cerebro:projects:memory:save", async (_e, projectId: string, text: string) => {
    if (!runtime) return { ok: false as const, error: "运行时未启动" };
    return await runtime.call("writeProjectMemory",projectId, text);
  });

  /** 切换/启用工具，返回 SDK 的真实 active 名单。 */
  ipcMain.handle("pi:tools:set", async (_e, names: string[]) => {
    try {
      return { ok: true as const, active: await runtime?.call("setActiveTools",names) ?? [] };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 应用一个智能体预设（工具集 + 信任 + 画像 + 技能域，四项都真实生效）。 */
  ipcMain.handle("pi:preset:apply", async (_e, preset: AgentPreset) => {
    try {
      settings = writeSettings({ ...settings, activeAgentId: preset.id });
      /**
       * 宿主侧方法走 call；直调在代理上不存在会抛，外层 catch 会连
       * 后面的「会话绑定专家」一起跳过（实测：绑定了但 bound=undefined）。
       */
      try {
        await runtime?.call("setExpertGrowthContext", {
          activeAgentId: preset.id,
          conversationAgents: settings.conversationAgents,
        });
      } catch (e) {
        console.warn(`[cerebro] 同步专家成长上下文失败：${(e as Error).message}`);
      }
      /**
       * ★ 会话绑定专家（权威记录点）：把本次切换绑定到**当前会话**名下。
       *
       * 为什么放主进程而不是渲染层 localStorage：切专家有三条触发通道
       * （@补全 / /expert 命令 / PlusMenu），外加门禁与集成脚本直走 IPC——
       * 渲染层回调只在其中一条链路上，绕过任何一条绑定就丢。
       * settings 是唯一所有通道共经的点，绑在这里不会漏。
       *
       * 会话 id 必须从 **runtime** 读（this.opts.conversationId），
       * 不能读 settings.conversationId——那是"上次保存的偏好"，同工作区
       * 切会话复用 runtime 时不刷新，实测为空串/旧值（UI 走查抓到）。
       * coding = 底座，绑定无意义（缺省就是它），但显式写上更一致。
       */
      const boundConv = runtime?.currentConversationId() ?? "";
      if (boundConv) {
        settings = writeSettings({
          ...settings,
          conversationAgents: { ...(settings.conversationAgents ?? {}), [boundConv]: preset.id },
        });
        /**
         * 绑定写盘后**广播给渲染层**：applyPreset 可能被门禁/集成脚本直调
         * IPC 触发（不经 React 的 rt.applyPreset），渲染层 settings 镜像
         * 不重拉就慢一拍——真实 UI 走查抓到的"绑定了但徽标不出"。
         */
        /**
         * setExpertGrowthContext 是宿主侧方法：ADR-0017 后必须走 call，
         * 直调在代理上不存在（取值是 undefined），会抛 TypeError 把整个
         * 绑定链路断在这里，且被外层 catch 吞成「应用预设失败」。
         * 失败不该挡绑定写盘，单独兜住。
         */
        try {
          await runtime?.call("setExpertGrowthContext", {
            activeAgentId: settings.activeAgentId,
            conversationAgents: settings.conversationAgents,
          });
        } catch (e) {
          console.warn(`[cerebro] 同步专家成长上下文失败：${(e as Error).message}`);
        }
        win?.webContents.send("pi:event", {
          type: "settings-changed",
          conversationId: boundConv,
          conversationAgents: settings.conversationAgents,
          activeAgentId: settings.activeAgentId,
        });
      }
      const applied = await applyPreset(preset);
      /**
       * 等技能重扫完成再返回。
       *
       * 这里的竞态比 start() 更容易撞上：用户点"切到渗透智能体"之后
       * 紧接着就发任务，而 setSkillDomains 的 reload 还没跑完 ——
       * 渗透智能体拿到的是编码域的技能清单，且界面显示"已切换"。
       * await 之后返回的是**重扫完的真实状态**，前端拿到的即所见。
       */
      await runtime?.call("reloadSkills");
      return { ok: true as const, ...applied, ...((await runtime?.call("skillFilterInfo")) ?? {}) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 技能域过滤的真实结果（设置页「可用技能」用它解释"为什么少了几个"）。
   *
   * 页面上不能只显示"你有 N 个技能"，那和系统提示里实际下发的是两回事。
   * 这里给的是过滤后的真实名单 + 被隐去的条目，让"技能不见了"可追溯。
   */
  ipcMain.handle("cerebro:skills:filter-info", async () => {
    try {
      return { ok: true as const, ...(await runtime?.call("skillFilterInfo") ?? {
        total: 0, kept: 0, dropped: [], failOpen: false, domains: [], available: [],
      }) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 切换当前智能体的技能域（不换预设，只调域；空数组 = 不过滤）。 */
  ipcMain.handle("cerebro:skills:domains", async (_e, domains: string[]) => {
    try {
      await runtime?.call("setSkillDomains", domains);
      await runtime?.call("reloadSkills");
      return { ok: true as const, skillDomains: domains };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 技能使用统计与淘汰建议（跨会话聚合；只给建议，不删文件）。
   *
   * 设置页用它回答"我这一堆技能里哪些其实从没用过"。聚合跨会话是必需的：
   * 技能库是全局资产，只看当前会话会让"30 天未使用"必然成立。
   */
  ipcMain.handle("cerebro:history:search", async (_e, query: string) => {
    try {
      return { ok: true as const, hits: await runtime?.call("searchPastSessions",String(query ?? "")) ?? [] };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message, hits: [] };
    }
  });

  bindBrowserShown((threadId, url) => showInAppBrowser(threadId, url));

  /* ─────────── 内嵌浏览器面板（ADR-0011）：状态/接管/视口对位 ─────────── */

  /** 面板拉取当前 tab 状态（active + 会话内 tabs）。 */
  ipcMain.handle("cerebro:browser:state", (_e, threadId: string) => {
    const host = sharedBrowser();
    if (!host) return { enabled: false as const, tabs: [], active: null };
    const ctx = { threadId: String(threadId ?? ""), agentId: null };
    host.focusThread(ctx.threadId);
    return { enabled: true as const, tabs: host.listTabs(ctx), active: host.activeTab(ctx.threadId) };
  });

  /** 用户在面板里打开/关闭 tab（与 agent 工具同一条路径，策略一致）。 */
  ipcMain.handle("cerebro:browser:open", (_e, payload: { threadId: string; url: string }) => {
    const host = sharedBrowser();
    if (!host) return { ok: false as const, error: "内置浏览器宿主没起来。重启应用后再回车。" };
    try {
      const tab = host.openTab(String(payload.url ?? ""), { threadId: String(payload.threadId ?? ""), agentId: null });
      showInAppBrowser(String(payload.threadId ?? ""), tab.url);
      return { ok: true as const, tab };
    } catch (e) {
      const code = (e as Error).message;
      const error = code === "browserUrlRequired"
        ? "地址是空的"
        : code === "browserUrlProtocol"
          ? "只接受 http 或 https"
          : code === "browserUrlTooLong"
            ? "地址太长"
            : code || "打不开这个地址";
      return { ok: false as const, error };
    }
  });

  ipcMain.handle("cerebro:browser:close", (_e, payload: { threadId: string; tabId: string }) => {
    const host = sharedBrowser();
    if (!host) return { ok: false as const, error: "browser unavailable" };
    try {
      // 用户关 tab 走 host.closeTab（不查接管——用户本来就是控制方）
      return { ok: true as const, ...host.closeTab(String(payload.tabId)) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 用户地址栏在当前 tab 导航（与 agent navigate 工具同一条 host 路径）。 */
  ipcMain.handle("cerebro:browser:navigate", async (_e, payload: { threadId: string; tabId: string; url?: string; direction?: "back" | "forward" | "reload" }) => {
    const host = sharedBrowser();
    if (!host) return { ok: false as const, error: "browser unavailable" };
    try {
      const snapshot = await host.navigate(String(payload.tabId), { threadId: String(payload.threadId ?? ""), agentId: null }, {
        ...(payload.url !== undefined ? { url: String(payload.url) } : {}),
        ...(payload.direction !== undefined ? { direction: payload.direction } : {}),
      });
      return { ok: true as const, snapshot };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /** 用户接管/释放：held=true 时 agent 的 tab 工具全部被拒。 */
  ipcMain.handle("cerebro:browser:takeover", (_e, payload: { tabId: string; held: boolean }) => {
    const host = sharedBrowser();
    if (!host) return { ok: false as const };
    host.setTakeover(String(payload.tabId), Boolean(payload.held));
    return { ok: true as const };
  });

  /** Renderer 回传 secret 输入（专用卡，值不落日志不进 trace）。 */
  ipcMain.handle("cerebro:browser:secret-input", async (_e, payload: { id: string; value: string | null }) => {
    await runtime?.call("resolveSecretInput",String(payload.id ?? ""), payload.value ?? null);
    return { ok: true as const };
  });

  /** Renderer 量出面板区域后对位 WebContentsView（窗口内容区坐标）。 */
  ipcMain.handle("cerebro:browser:rect", (_e, rect: { x: number; y: number; width: number; height: number } | null) => {
    const host = sharedBrowser();
    if (!host) return { ok: false as const };
    host.setBrowserRect(rect);
    return { ok: true as const };
  });

  ipcMain.handle("cerebro:skills:usage", async () => {
    try {
      return { ok: true as const, ...(await runtime?.call("skillUsageInfo") ?? {
        file: "", globalFile: "", summary: "运行时未启动", usages: [], candidates: [],
        visible: 0, sessionsScanned: 0, truncated: false,
      }) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  ipcMain.handle("pi:persona", async (_e, persona: string) => {
    await runtime?.call("setPersona",persona);
    return { ok: true as const };
  });

  ipcMain.handle("pi:session-name", async (_e, name: string) => {
    await runtime?.call("setSessionName",name);
    return { ok: true as const };
  });

  /** 读会话内文件（走真实路径守卫）。 */
  ipcMain.handle("cerebro:read-file", async (_e, relPath: string) => {
    if (!runtime) return { ok: false as const, error: "Pi Runtime 未启动" };
    return runtime.call("readFile",relPath);
  });

  /** 路径守卫自检：真的跑一遍 decidePath。 */
  ipcMain.handle("cerebro:guard-probe", async (): Promise<GuardProbeResult[]> => (await runtime?.call<GuardProbeResult[]>("guardProbe")) ?? []);

  /** 证据链（本地 JSONL）。 */
  ipcMain.handle("cerebro:trace", async (_e, limit?: number): Promise<TraceRecord[]> => (await runtime?.call<TraceRecord[]>("traceTail", limit ?? 80)) ?? []);

  /** 导出 Pi 会话（SDK 原生）。 */
  ipcMain.handle("cerebro:export-session", async () => {
    try {
      return { ok: true as const, path: await runtime?.call("exportSession") ?? "" };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  /**
   * 文件侧栏树（只读）。
   *
   * 不传 root 时扫当前会话目录。传 root 只给侧栏换一个浏览根，
   * 不改 runtime.workspace —— 任务写出的文件仍落在会话目录。
   */
  ipcMain.handle("cerebro:filetree", async (_e, root?: string) => {
    const fallback = runtime?.workspace;
    const requested = typeof root === "string" ? root.trim() : "";
    const ws = requested || fallback;
    if (!ws) return { ok: false as const, error: "未启动" };
    const resolved = path.resolve(ws);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false as const, error: "目录不存在" };
    }
    try {
      return { ok: true as const, root: resolved, tree: readTree(resolved, 0) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  shutdownExternalBrowser();
  /**
   * 共享宿主只杀一次。逐条 kill 在共享模式下只是 drop 会话，
   * 进程要在登记清完后单独结束，否则 Node 会留在活动监视器里。
   */
  runtime = null;
  parked.clear();
  sessionHosts.clear();
  killSharedHost();
  if (process.platform !== "darwin") app.quit();
});

/* ─────────── 关应用：先请宿主优雅退役 ───────────
 *
 * 退出协议两级：
 *   1. before-quit 主动发 { t:"dispose" } → 宿主并行退役全部 ModelRuntime
 *      （等在途凭据写完，内部有界 5s）后 exit(0)；
 *   2. 1.5s 宽限期内没退的，交给 Electron 退出时的 SIGTERM —— 宿主
 *      SIGTERM 处理按同样语义退役（3s 上限）后自退。
 *
 * 为什么不完全依赖 SIGTERM：宽限路径让「凭据写完再退」是主进程可观测
 * 的确定时序，而不是退出竞速的附属品；两条路径语义一致，谁先到谁生效。
 */
let quitGraceArmed = false;
app.on("before-quit", (e) => {
  if (quitGraceArmed) return;
  quitGraceArmed = true;
  const hosts = [...sessionHosts.values(), ...parked.values(), ...(runtime ? [runtime] : [])]
    .filter((h) => h.alive());
  for (const h of hosts) {
    try {
      h.disposeHost();
    } catch {
      /* 端口已关：交给 SIGTERM 兜底 */
    }
  }
  if (hosts.length > 0) {
    e.preventDefault();
    setTimeout(() => app.quit(), 1500);
  }
});

interface TreeNode {
  name: string;
  kind: "dir" | "file";
  size?: number;
  children?: TreeNode[];
}

/** 递归读目录，限深，跳过明显的噪音目录。 */
function readTree(root: string, depth: number): TreeNode[] {
  if (depth > 3) return [];
  const IGNORE = new Set(["node_modules", ".git", ".venv", "__pycache__", ".DS_Store", ".cerebro"]);
  const out: TreeNode[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (IGNORE.has(ent.name)) continue;
    if (ent.isDirectory()) {
      out.push({ name: ent.name, kind: "dir", children: readTree(path.join(root, ent.name), depth + 1) });
    } else {
      let size = 0;
      try { size = fs.statSync(path.join(root, ent.name)).size; } catch { /* 忽略 */ }
      out.push({ name: ent.name, kind: "file", size });
    }
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
}
