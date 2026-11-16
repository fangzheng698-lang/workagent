/**
 * BrowserHost —— 内嵌浏览器的 tab 状态机与安全外壳（ADR-0011 §4/§5/§6）。
 *
 * ## 职责
 *
 *   · tab 创建/关闭/popup 收编（window-open 拦截为受管 tab）
 *   · revision 递增（页内导航也递增 —— stale ref 防护的另一半）
 *   · 每 tab 串行操作队列（Promise 链：响应即返，收尾 drain 完才放行下一个）
 *   · 持久分区（登录态）与 state 文件恢复
 *   · 导航/权限/下载策略接线（browser-policy.ts 全部钩子）
 *   · 接管一票否决（用户接管中，所有带 tabId 的工具拒绝）
 *   · 空闲卸载（30 分钟清扫）
 *
 * 不负责：CDP 语义（browser-cdp.ts）、工具 schema（browser-schema.ts）。
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
/**
 * electron 必须**延迟**取，不能静态命名导入。
 *
 * 本文件被 pi-runtime.ts 静态引入，而 pi-runtime 在 ADR-0017 之后跑在
 * utilityProcess（会话宿主，不是完整 Electron）。electron 包对 ESM 只暴露
 * default，命名导入会在链接期直接抛
 *   The requested module 'electron' does not provide an export named 'BrowserWindow'
 * 于是会话宿主 init 失败、runtime 恒为 null，界面上所有 IPC 都变成
 * 「Pi Runtime 未启动」。宿主里根本不会创建浏览器视图，延迟到真正需要时
 * 再 require 既能加载又能保住主进程原有行为。
 */
type ElectronBrowserApi = {
  session: typeof import("electron").session;
  WebContentsView: typeof import("electron").WebContentsView;
  BrowserWindow: typeof import("electron").BrowserWindow;
};

let electronBrowserApi: ElectronBrowserApi | null = null;
function electronBrowser(): ElectronBrowserApi {
  if (!electronBrowserApi) {
    /**
     * 不能 require("electron")。
     *
     * 会话宿主也是 Node，require 会拿到 npm 的 electron 包（路径字符串），
     * 不是主进程 API。WebContentsView 因此恒为 undefined，打开被拒，
     * 侧栏一直是空的。主进程的 app/BrowserWindow 已经在 global 上。
     */
    const g = globalThis as { BrowserWindow?: ElectronBrowserApi["BrowserWindow"] };
    const fromProcess = process.versions?.electron && g.BrowserWindow
      ? (g as unknown as ElectronBrowserApi)
      : null;
    if (!fromProcess?.WebContentsView || !fromProcess.session) {
      throw new Error("浏览器工具只能在 Electron 主进程中使用");
    }
    electronBrowserApi = fromProcess;
  }
  return electronBrowserApi;
}
import { BrowserCdp, type BrowserSnapshot } from "./browser-cdp.js";
import { BrowserRecorder, type RecordingArtifact } from "./browser-recorder.js";
import type { BrowserTarget } from "./browser-schema.js";
import {
  DOWNLOAD_LIMITS,
  agentBrowserPartition,
  isAllowedBrowserPermission,
  isAllowedMainUrl,
  normalizeBrowserUrl,
  persistentBrowserUrl,
  sanitizeDownloadName,
  sessionBrowserUserAgent,
} from "./browser-policy.js";

/* ─────────── 生命周期常量（ADR-0011 §5） ─────────── */

const IDLE_TAB_SLEEP_MS = 30 * 60_000;
const IDLE_TAB_SWEEP_MS = 60_000;
const MAX_ACTIVE_DOWNLOADS = DOWNLOAD_LIMITS.maxActive;
const MAX_DOWNLOAD_BYTES = DOWNLOAD_LIMITS.maxBytes;
const STATE_VERSION = 2;

export const SHARED_PARTITION = "persist:cortex-browser";

interface HostTab {
  id: string;
  view: import("electron").WebContentsView;
  cdp: BrowserCdp;
  /** 持久化用的 URL（剥 OAuth 凭据、只记 http/https）。 */
  requestedUrl: string;
  ownerThreadId: string | null;
  ownerAgentId: string | null;
  revision: number;
  partition: string;
  popup: boolean;
  openerTabId?: string;
  /** 串行队列：前一个操作的收尾 Promise。 */
  queueTail: Promise<unknown>;
  /** 队列深度（UI 显示"agent 正在操作"）。 */
  pendingOperations: number;
  /**
   * 密钥保护态（登录流程进行中）：快照/截屏/evaluate 全拒。
   * secret 填充期间记录受保护 origin，主帧导航后解除。
   */
  secretProtection: boolean;
  /** 当前 secret 保护的 origin（https 强制）。用于提交后清字段校验与跨 tab 检查。 */
  secretOrigin?: string;
  /** secret 已提交（进入"确认字段已清空"观察期）。 */
  secretSubmitted?: boolean;
  /** 用户接管中：所有 agent 工具拒绝。 */
  takeoverHeld: boolean;
  /** 空闲睡眠中：页面已卸载成空白页，tab 保留，工具触碰时唤醒。 */
  pageUnloaded: boolean;
  lastUsedAt: number;
}

export interface TabSummary {
  id: string;
  url: string;
  title: string;
  ownerThreadId: string | null;
  popup: boolean;
  openerTabId?: string;
  pendingOperations: number;
  loading: boolean;
}

export interface BrowserToolContext {
  threadId: string;
  agentId: string | null;
}

interface StoredTab {
  id: string;
  url: string;
  ownerThreadId: string | null;
  ownerAgentId: string | null;
  partition: string;
  popup: boolean;
  openerTabId?: string;
}

interface StoredState {
  version: typeof STATE_VERSION;
  activeTabId: string | null;
  tabs: StoredTab[];
}

export class BrowserHost {
  private readonly tabs = new Map<string, HostTab>();
  private activeTabId: string | null = null;
  private readonly downloadsRoot: string;
  private readonly statePath: string;
  private activeDownloads = 0;
  private destroying = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private configuredSessions = new Set<import("electron").Session>();
  private attachedViewId: string | null = null;
  /** 面板正在显示哪条会话。切走只换可见 view，不关别人的 tab。 */
  private focusedThreadId: string | null = null;
  /** 每条会话自己的当前 tab。全局 activeTabId 会让 B 打开页面时盖掉 A。 */
  private activeByThread = new Map<string, string>();
  private browserRect: { x: number; y: number; width: number; height: number } | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  /** tab 录制（WebM，5min/100MB 上限）。 */
  private readonly recorder: BrowserRecorder;

  constructor(
    private readonly mainWindow: import("electron").BrowserWindow,
    /** state 文件与下载数据根目录（默认 userData/browser）。 */
    private readonly rootDir: string,
  ) {
    this.downloadsRoot = path.join(rootDir, "downloads");
    this.statePath = path.join(rootDir, "browser-state.json");
    fs.mkdirSync(this.downloadsRoot, { recursive: true });
    this.recorder = new BrowserRecorder(this.downloadsRoot);
  }

  /** 应用就绪后调用：恢复上次会话的 tab 并启动空闲清扫。 */
  start(): void {
    this.restoreState();
    this.sweepTimer = setInterval(() => this.sweepIdleTabs(), IDLE_TAB_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  shutdown(): void {
    this.destroying = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistState();
    for (const tab of this.tabs.values()) {
      tab.cdp.detach();
      this.detachFromWindow(tab);
    }
    this.tabs.clear();
  }

  /* ─────────── 分区与 session ─────────── */

  /**
   * tab 用哪个分区。
   *
   * 默认按会话隔离：两条会话打开同一个站点，cookie 不共用。
   * CEREBRO_BROWSER_ISOLATE_AGENT=1 仍按 agent 隔离，给明确要求共享登录的协作场景。
   * tab 建立后分区终身固定。
   */
  private partitionFor(agentId: string | null, threadId?: string | null): string {
    if (agentId && process.env.CEREBRO_BROWSER_ISOLATE_AGENT === "1") {
      return agentBrowserPartition(agentId);
    }
    if (threadId) return agentBrowserPartition(`thread:${threadId}`);
    return SHARED_PARTITION;
  }

  private sessionFor(partition: string): import("electron").Session {
    const session = electronBrowser().session.fromPartition(partition);
    if (!this.configuredSessions.has(session)) {
      this.configuredSessions.add(session);
      this.configureSession(session);
    }
    return session;
  }

  /** 对分区施加统一策略（UA/权限/下载）。每分区一次。 */
  private configureSession(session: import("electron").Session): void {
    // Electron 无 app.getUserAgent()：从默认 session 取 UA 再剥自标识
    session.setUserAgent(sessionBrowserUserAgent(electronBrowser().session.defaultSession.getUserAgent()));
    session.setPermissionRequestHandler((_wc, permission, callback) =>
      callback(isAllowedBrowserPermission(permission)),
    );
    session.setPermissionCheckHandler((_wc, permission) => isAllowedBrowserPermission(permission));
    session.on("will-download", (_event, item) => {
      if (this.activeDownloads >= MAX_ACTIVE_DOWNLOADS || item.getTotalBytes() > MAX_DOWNLOAD_BYTES) {
        item.cancel();
        return;
      }
      const savePath = path.join(this.downloadsRoot, sanitizeDownloadName(item.getFilename()));
      item.setSavePath(savePath);
      this.activeDownloads += 1;
      item.once("done", () => {
        this.activeDownloads -= 1;
      });
    });
  }

  /* ─────────── tab 创建/关闭 ─────────── */

  openTab(
    url: string,
    ctx: BrowserToolContext,
    opts: { popup?: boolean; openerTabId?: string; partition?: string } = {},
  ): TabSummary {
    if (this.destroying) throw new Error("browser is shutting down");
    const normalized = normalizeBrowserUrl(url);
    const partition = opts.partition ?? this.partitionFor(ctx.agentId, ctx.threadId);
    const session = this.sessionFor(partition);

    const view = new (electronBrowser().WebContentsView)({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        session,
      },
    });
    const tab: HostTab = {
      id: randomUUID(),
      view,
      cdp: new BrowserCdp("", view.webContents),
      requestedUrl: persistentBrowserUrl(normalized),
      ownerThreadId: ctx.threadId,
      ownerAgentId: ctx.agentId,
      revision: 0,
      partition,
      popup: opts.popup ?? false,
      ...(opts.openerTabId ? { openerTabId: opts.openerTabId } : {}),
      queueTail: Promise.resolve(),
      pendingOperations: 0,
      secretProtection: false,
      takeoverHeld: false,
      pageUnloaded: false,
      lastUsedAt: Date.now(),
    };
    this.tabs.set(tab.id, tab);
    this.bindTabEvents(tab);
    this.rememberThreadTab(ctx.threadId, tab.id);
    /**
     * 先挂上窗口再加载。
     *
     * 只 loadURL 不 attach 时，页面在内存里，侧栏仍是空的「输入网址」。
     * 地址栏回车走的就是这条路径，必须和 remember 失败时一样兜底挂上。
     */
    if (this.attachedViewId !== tab.id) this.attachToWindow(tab);
    void view.webContents.loadURL(normalized).catch(() => {
      /* 导航失败由 did-fail-load / 面板错误条呈现，不让未处理拒绝冒泡 */
    });
    this.schedulePersist();
    return this.summaryOf(tab);
  }

  closeTab(tabId: string): { closed: boolean } {
    const tab = this.tabs.get(tabId);
    if (!tab) return { closed: false };
    const owner = tab.ownerThreadId;
    tab.cdp.detach();
    this.detachFromWindow(tab);
    this.tabs.delete(tabId);
    this.forgetThreadTab(tabId, owner);
    this.schedulePersist();
    return { closed: true };
  }

  listTabs(ctx: BrowserToolContext): TabSummary[] {
    return [...this.tabs.values()]
      .filter((t) => t.ownerThreadId === ctx.threadId)
      .map((t) => this.summaryOf(t));
  }

  activeTab(threadId?: string): TabSummary | null {
    const id = threadId
      ? this.activeByThread.get(threadId)
      : this.focusedThreadId
        ? this.activeByThread.get(this.focusedThreadId)
        : this.activeTabId;
    const tab = id ? this.tabs.get(id) : undefined;
    return tab ? this.summaryOf(tab) : null;
  }

  /**
   * 切到这条会话时，面板只显示它自己的当前 tab。
   * 别的会话的页面留在内存里，不卸载，也不被这次切换关掉。
   */
  focusThread(threadId: string): void {
    this.focusedThreadId = threadId;
    const id = this.activeByThread.get(threadId);
    const tab = id ? this.tabs.get(id) : undefined;
    if (!tab) {
      if (this.attachedViewId) {
        const prev = this.tabs.get(this.attachedViewId);
        if (prev) this.detachFromWindow(prev);
      }
      return;
    }
    this.attachToWindow(tab);
  }

  private rememberThreadTab(threadId: string, tabId: string): void {
    if (threadId) this.activeByThread.set(threadId, tabId);
    this.activeTabId = tabId;
    if (!this.focusedThreadId || this.focusedThreadId === threadId) {
      const tab = this.tabs.get(tabId);
      if (tab) this.attachToWindow(tab);
    }
  }

  private forgetThreadTab(tabId: string, owner: string | null): void {
    for (const [threadId, id] of [...this.activeByThread.entries()]) {
      if (id !== tabId && threadId !== owner) continue;
      if (id !== tabId) continue;
      const next = [...this.tabs.values()].find((t) => t.ownerThreadId === threadId)?.id;
      if (next) this.activeByThread.set(threadId, next);
      else this.activeByThread.delete(threadId);
      if (this.focusedThreadId === threadId && next) {
        const tab = this.tabs.get(next);
        if (tab) this.attachToWindow(tab);
      }
    }
    if (this.activeTabId === tabId) {
      this.activeTabId = this.focusedThreadId
        ? this.activeByThread.get(this.focusedThreadId) ?? null
        : this.activeByThread.values().next().value ?? null;
    }
  }

  private summaryOf(tab: HostTab): TabSummary {
    return {
      id: tab.id,
      url: tab.requestedUrl,
      title: tab.view.webContents.getTitle(),
      ownerThreadId: tab.ownerThreadId,
      popup: tab.popup,
      ...(tab.openerTabId ? { openerTabId: tab.openerTabId } : {}),
      pendingOperations: tab.pendingOperations,
      loading: tab.view.webContents.isLoading(),
    };
  }

  /* ─────────── 接管判定（一票否决，所有 tab 工具的必经之路） ─────────── */

  /** 接管中抛"under takeover"；保护中抛"protected"；不存在抛"unknown tab"。 */
  private requireToolTab(tabId: string, ctx: BrowserToolContext): HostTab {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.ownerThreadId !== ctx.threadId) throw new Error(`Unknown browser tab: ${tabId}`);
    if (tab.takeoverHeld) throw new Error(`Browser tab is under user takeover: ${tabId}`);
    if (tab.secretProtection) throw new Error("Browser inspection is protected during authentication. Use takeover.");
    if (tab.pageUnloaded) this.wakeTab(tab);
    return tab;
  }

  setTakeover(tabId: string, held: boolean): void {
    const tab = this.tabs.get(tabId);
    if (tab) tab.takeoverHeld = held;
  }

  /* ─────────── 串行队列：响应即返，收尾 drain 完才放行下一个 ─────────── */

  private enqueue<A>(tab: HostTab, operation: () => Promise<A>): Promise<A> {
    const previous = tab.queueTail;
    tab.pendingOperations += 1;
    const run = previous.then(operation, operation);
    tab.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    void run.finally(() => {
      tab.pendingOperations -= 1;
      tab.lastUsedAt = Date.now();
    });
    return run;
  }

  /* ─────────── secret 双通道（P3，引擎三段式 + Cortex 审批卡） ─────────── */

  /**
   * secret 流程编排：
   *
   *   1. agent 调 cortex_browser_submit_secret（声明字段+提交方式，无值）；
   *   2. host.prepareSecret → 引擎校验字段链 + 取 enter/clear 闭包；
   *   3. host 经 PiRuntime 审批卡请求用户批准（"此次填充到该 HTTPS origin"）；
   *   4. 批准 → UI 把用户输入的 secret 传给 enter(secret)（native 输入）；
   *   5. 提交后 host 调 clear(secret) 做残留扫描：全清才解除保护态。
   *
   * secret 值只出现在步骤 4 的内存参数里：不进 agent 上下文、不进日志、
   * 不进 trace、不进本文件任何持久化。
   */
  async submitSecretFlow(
    tabId: string,
    ctx: BrowserToolContext,
    input: {
      targets: Array<Record<string, unknown>>;
      submission: "on_input" | "enter" | "click";
      submitTarget?: Record<string, unknown>;
      /** 用户输入的 secret；由 UI 在批准后传入。agent 侧永远拿不到。 */
      secret: string;
      submitSelector?: string;
    },
    requestApproval: (info: { origin: string; fieldCount: number }) => Promise<boolean>,
  ): Promise<{ status: "filled" | "denied" | "failed"; error?: string; residual?: boolean }> {
    const tab = this.requireToolTab(tabId, ctx);
    const url = tab.view.webContents.getURL();
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return { status: "failed", error: "current page has no valid origin" };
    }
    if (!url.startsWith("https://")) {
      return { status: "failed", error: "secret fill requires HTTPS. Use request_takeover." };
    }
    if (tab.secretProtection) return { status: "failed", error: "another secret flow is active" };

    let enter: ((secret: string) => Promise<void>) | null = null;
    let clear: ((secret: string) => Promise<boolean>) | null = null;
    await this.enqueue(tab, async () => {
      const prepared = await tab.cdp.prepareSecret({
        targets: input.targets as never,
        origin,
        submission: input.submission,
        ...(input.submitTarget ? { submitTarget: input.submitTarget as never } : {}),
      });
      enter = prepared.enter;
      clear = prepared.clear;
      return prepared.fields;
    });
    if (!enter || !clear) return { status: "failed", error: "target preparation failed" };

    tab.secretProtection = true;
    tab.secretOrigin = origin;

    try {
      const approved = await requestApproval({ origin, fieldCount: input.targets.length });
      if (!approved) {
        this.cancelSecret(tabId);
        return { status: "denied" };
      }
      await this.enqueue(tab, async () => {
        await (enter as (s: string) => Promise<void>)(input.secret);
        return null;
      });
      // 提交后清残留（重试到干净或 5 次失败；失败保持保护态）
      let residual = false;
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 1000));
        residual = !(await (clear as (s: string) => Promise<boolean>)(input.secret));
        if (!residual) break;
      }
      if (!residual) {
        this.cancelSecret(tabId);
        return { status: "filled" };
      }
      return { status: "failed", error: "secret still readable on page. Take over to check.", residual: true };
    } catch (e) {
      // 失败保留保护态：页面可能已收到值，需要用户接管收尾
      return { status: "failed", error: (e as Error).message, residual: true };
    }
  }

  cancelSecret(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.secretProtection = false;
    tab.secretOrigin = undefined;
    tab.secretSubmitted = undefined;
  }

  /* ─────────── 工具入口（host 校验 → 队列 → cdp → 新快照） ─────────── */

  async snapshot(tabId: string, ctx: BrowserToolContext): Promise<BrowserSnapshot> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, async () => {
      tab.revision += 1;
      return tab.cdp.snapshot({ tabId, revision: tab.revision });
    });
  }

  async navigate(
    tabId: string,
    ctx: BrowserToolContext,
    input: { url?: string; direction?: "back" | "forward" | "reload"; timeoutMs?: number },
  ): Promise<BrowserSnapshot> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, async () => {
      if (input.url) {
        const url = normalizeBrowserUrl(input.url);
        if (!isAllowedMainUrl(url)) throw new Error("navigation blocked by policy");
        tab.requestedUrl = persistentBrowserUrl(url);
        await tab.view.webContents.loadURL(url);
      } else if (input.direction === "back") {
        if (!tab.view.webContents.navigationHistory.canGoBack()) throw new Error("no back entry");
        tab.view.webContents.navigationHistory.goBack();
      } else if (input.direction === "forward") {
        if (!tab.view.webContents.navigationHistory.canGoForward()) throw new Error("no forward entry");
        tab.view.webContents.navigationHistory.goForward();
      } else if (input.direction === "reload") {
        tab.view.webContents.reload();
      } else {
        throw new Error("navigate needs url or direction");
      }
      await tab.cdp.waitFor({ state: "load" }, input.timeoutMs ?? 15_000);
      tab.revision += 1;
      return tab.cdp.snapshot({ tabId, revision: tab.revision });
    });
  }

  async act(
    tabId: string,
    ctx: BrowserToolContext,
    action: { type: "click" | "type" | "press" | "scroll" | "select_option"; args: Record<string, unknown> },
  ): Promise<BrowserSnapshot> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, async () => {
      tab.revision += 1; // 动作必然使旧快照失效
      const revision = tab.revision;
      if (action.type === "click") {
        const result = await tab.cdp.click(action.args.target as BrowserTarget);
        if (!result.ok) throw new Error(result.error ?? "click failed");
      } else if (action.type === "type") {
        const result = await tab.cdp.type(action.args.target as BrowserTarget, String(action.args.text ?? ""));
        if (!result.ok) throw new Error(result.error ?? "type failed");
      } else if (action.type === "select_option") {
        const result = await tab.cdp.selectOption(action.args.target as BrowserTarget, String(action.args.value ?? ""));
        if (!result.ok) throw new Error(result.error ?? "select_option failed");
      } else if (action.type === "press") {
        await tab.cdp.press(String(action.args.key ?? "Enter"), (action.args.modifiers as string[]) ?? []);
      } else if (action.type === "scroll") {
        await tab.cdp.scroll(Number(action.args.deltaY ?? 600));
      }
      await tab.cdp.waitFor({ state: "load" }, 8_000).catch(() => undefined);
      return tab.cdp.snapshot({ tabId, revision });
    });
  }

  async waitFor(
    tabId: string,
    ctx: BrowserToolContext,
    cond: { text?: string; url?: string; state?: "load" | "domcontentloaded" | "dom-quiet"; timeoutMs?: number },
  ): Promise<BrowserSnapshot> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, async () => {
      await tab.cdp.waitFor(cond, cond.timeoutMs ?? 10_000);
      tab.revision += 1;
      return tab.cdp.snapshot({ tabId, revision: tab.revision });
    });
  }

  async evaluate(tabId: string, ctx: BrowserToolContext, expression: string): Promise<unknown> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, () => tab.cdp.evaluate(expression).then((r) => r.value));
  }

  /**
   * fill_fields 事务编排（OpenBot 语义）：快照 revision 校验 → 引擎事务
   * → 结束后回新快照。进度只含下标，不含字段文本。
   */
  async fillFields(
    tabId: string,
    ctx: BrowserToolContext,
    input: { fields: Array<{ ref: string; text: string }>; revision: number; timeoutMs?: number },
  ): Promise<{ progress: { confirmed: number[]; failedIndex: number | null; uncertainIndex: number | null } }> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, async () => {
      const progress = { confirmed: [] as number[], failedIndex: null as number | null, uncertainIndex: null as number | null, stopped: false };
      try {
        await tab.cdp.fillFields(
          input.revision,
          input.fields,
          Date.now() + Math.min(input.timeoutMs ?? 30_000, 30_000),
          progress,
          () => {
            if (tab.takeoverHeld) throw new Error("policy_changed");
            if (tab.secretProtection) throw new Error("policy_changed");
          },
        );
      } finally {
        tab.revision += 1; // 填充后旧快照失效
      }
      return { progress };
    });
  }

  async setEnvironment(
    tabId: string,
    ctx: BrowserToolContext,
    input: {
      preset?: "fill" | "desktop" | "tablet" | "mobile" | "custom";
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      colorScheme?: "light" | "dark" | "system";
      reducedMotion?: boolean;
    },
  ): Promise<void> {
    const tab = this.requireToolTab(tabId, ctx);
    await this.enqueue(tab, async () => {
      await tab.cdp.setEnvironment(input);
      tab.revision += 1; // 视口变化可能触发响应式布局
      return null;
    });
  }

  async recordingStart(tabId: string, ctx: BrowserToolContext): Promise<{ ok: boolean }> {
    const tab = this.requireToolTab(tabId, ctx);
    if (tab.pageUnloaded) this.wakeTab(tab);
    await this.recorder.start(tabId, tab.view.webContents);
    return { ok: true };
  }

  async recordingStop(tabId: string, ctx: BrowserToolContext): Promise<RecordingArtifact> {
    this.requireToolTab(tabId, ctx);
    return this.recorder.stop(tabId);
  }

  async screenshot(tabId: string, ctx: BrowserToolContext): Promise<Buffer> {
    const tab = this.requireToolTab(tabId, ctx);
    return this.enqueue(tab, () => tab.cdp.screenshot());
  }

  /* ─────────── 事件绑定：revision 递增 + 导航守卫 + popup 收编 ─────────── */

  private bindTabEvents(tab: HostTab): void {
    const contents = tab.view.webContents;
    contents.on("did-navigate", (_e, url) => {
      if (!this.tabs.has(tab.id)) return;
      if (isAllowedMainUrl(url)) tab.requestedUrl = persistentBrowserUrl(url);
      tab.revision += 1; // 导航 = 所有旧 ref 全部失效
      this.schedulePersist();
    });
    contents.on("did-navigate-in-page", (_e, url) => {
      if (!this.tabs.has(tab.id)) return;
      if (isAllowedMainUrl(url)) tab.requestedUrl = persistentBrowserUrl(url);
      tab.revision += 1; // SPA 路由同样使 ref 失效
      this.schedulePersist();
    });
    contents.on("will-navigate", (event, url) => {
      if (!isAllowedMainUrl(url)) event.preventDefault();
    });
    contents.on("will-redirect", (event) => {
      if (!event.isMainFrame) return;
      if (!isAllowedMainUrl(event.url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (this.destroying || !this.tabs.has(tab.id)) return { action: "deny" };
      if (!isAllowedMainUrl(url)) return { action: "deny" };
      if (tab.secretProtection) return { action: "deny" };
      // 收编为受管 popup tab：保留 opener 关系与 OAuth 回调消息。
      // 自己建 tab 后拒绝 Electron 默认建窗。
      try {
        this.openTab(url, { threadId: tab.ownerThreadId ?? "", agentId: tab.ownerAgentId }, {
          popup: true,
          openerTabId: tab.id,
          partition: tab.partition,
        });
      } catch {
        return { action: "deny" };
      }
      return { action: "deny" };
    });
    contents.on("render-process-gone", () => {
      this.closeTab(tab.id);
    });
  }

  /* ─────────── 窗口挂载（右侧面板显示当前 active tab） ─────────── */

  private attachToWindow(tab: HostTab): void {
    if (this.attachedViewId && this.attachedViewId !== tab.id) {
      const prev = this.tabs.get(this.attachedViewId);
      if (prev) this.mainWindow.contentView.removeChildView(prev.view);
    }
    this.mainWindow.contentView.addChildView(tab.view);
    this.attachedViewId = tab.id;
    this.layoutAttachedView();
  }

  private detachFromWindow(tab: HostTab): void {
    if (this.attachedViewId === tab.id) {
      this.mainWindow.contentView.removeChildView(tab.view);
      this.attachedViewId = null;
    }
  }

  /** 右侧面板的显示区域（Renderer 量出后告知；坐标 = 内容区坐标）。 */
  setBrowserRect(rect: { x: number; y: number; width: number; height: number } | null): void {
    this.browserRect = rect;
    this.layoutAttachedView();
  }

  private layoutAttachedView(): void {
    if (!this.attachedViewId) return;
    const tab = this.tabs.get(this.attachedViewId);
    if (!tab) return;
    if (!this.browserRect || this.browserRect.width <= 0 || this.browserRect.height <= 0) {
      // 面板收起：把 view 从窗口移除——native 层在 renderer 之上，
      // 留在窗口里（哪怕移到角落）也可能压住其他 UI
      this.mainWindow.contentView.removeChildView(tab.view);
      return;
    }
    if (!this.mainWindow.contentView.children.includes(tab.view)) {
      this.mainWindow.contentView.addChildView(tab.view);
    }
    tab.view.setBounds({ ...this.browserRect });
  }

  /* ─────────── 空闲清扫 ─────────── */

  /**
   * 空闲清扫（OpenBot 语义：睡眠而非关闭）。
   *
   * tab 保留（用户还能看到标题/URL，agent 下轮还能续），只把页面
   * 卸载成空白页省内存——每个空闲 tab 都是一个活的 renderer 进程。
   * 下次任何工具触碰该 tab 时自动重新加载。
   */
  private sweepIdleTabs(): void {
    if (this.destroying) return;
    const now = Date.now();
    for (const tab of this.tabs.values()) {
      if (tab.pendingOperations > 0 || tab.pageUnloaded) continue;
      if (now - tab.lastUsedAt < IDLE_TAB_SLEEP_MS) continue;
      this.sleepTab(tab);
    }
  }

  /** 卸载页面省内存；tab 与它的持久分区都保留。 */
  private sleepTab(tab: HostTab): void {
    if (tab.pageUnloaded || tab.pendingOperations > 0) return;
    tab.pageUnloaded = true;
    tab.cdp.detach();
    void tab.view.webContents.loadURL("about:blank").catch(() => undefined);
  }

  /** 工具触碰前唤醒：pageUnloaded 的 tab 重新加载它记住的 URL。 */
  private wakeTab(tab: HostTab): void {
    if (!tab.pageUnloaded) return;
    tab.pageUnloaded = false;
    void tab.view.webContents.loadURL(tab.requestedUrl).catch(() => undefined);
  }

  /* ─────────── 持久化：state 文件 ─────────── */

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistState(), 500);
  }

  private persistState(): void {
    if (this.destroying) return;
    try {
      const state: StoredState = {
        version: STATE_VERSION,
        activeTabId: this.activeTabId,
        tabs: [...this.tabs.values()]
          .filter((t) => !t.popup) // popup 不恢复：OAuth 回调无法续
          .map((t) => ({
            id: t.id,
            url: t.requestedUrl,
            ownerThreadId: t.ownerThreadId,
            ownerAgentId: t.ownerAgentId,
            partition: t.partition,
            popup: false,
            ...(t.openerTabId && this.tabs.has(t.openerTabId) ? { openerTabId: t.openerTabId } : {}),
          })),
      };
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      fs.renameSync(tmp, this.statePath);
    } catch (e) {
      console.warn(`[browser] state 保存失败：${(e as Error).message}`);
    }
  }

  private restoreState(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as StoredState;
      if (parsed?.version !== STATE_VERSION || !Array.isArray(parsed.tabs)) return;
      for (const stored of parsed.tabs) {
        if (!isAllowedMainUrl(stored.url)) continue; // malformed url 的 tab 丢弃，不回退
        try {
          const summary = this.openTab(stored.url, {
            threadId: stored.ownerThreadId ?? "",
            agentId: stored.ownerAgentId,
          }, { partition: stored.partition, popup: false, ...(stored.openerTabId ? { openerTabId: stored.openerTabId } : {}) });
          if (stored.ownerThreadId) this.activeByThread.set(stored.ownerThreadId, summary.id);
        } catch {
          /* 单个 tab 恢复失败不影响其他 */
        }
      }
      this.activeTabId = parsed.activeTabId && this.tabs.has(parsed.activeTabId) ? parsed.activeTabId : this.tabs.keys().next().value ?? null;
    } catch (e) {
      console.warn(`[browser] state 恢复失败（按全新会话处理）：${(e as Error).message}`);
    }
  }
}
