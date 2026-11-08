/**
 * 外部浏览器 —— 用户机器上的独立 Chrome/Edge 窗口，经本机 CDP 驱动。
 *
 * ## 和内嵌浏览器的分工（ADR-0012）
 *
 *   cortex_browser_*  = 应用内 WebContentsView。用户和 agent 看同一个面板，
 *                       登录态在 persist:cortex-browser，走 webContents.debugger。
 *   cortex_chrome_*   = 本模块。独立进程 + 专用 profile，窗口在应用外，
 *                       走 127.0.0.1 的 DevTools HTTP + WebSocket。
 *
 * 两者不共享 tab、不共享 cookie、不共享工具名。需要「日常浏览器里已经登录的
 * 那个标签」时，只能 attach 到用户自己用 --remote-debugging-port 打开的实例；
 * 默认 launch 绝不会挂到日常 profile 上（会抢 Chrome 单例锁，也会把 agent
 * 的登录态写进用户日常环境）。
 *
 * ## 安全底线
 *
 *   · HTTP/WS 只打 127.0.0.1 / ::1，显式不走代理。
 *   · 导航只许 http/https。
 *   · evaluate 只读：表达式里出现赋值/调用形态直接拒绝，不送进页面。
 *   · 截图单张上限，超了不进工具结果。
 *   · 不实现密码填充。登录交给用户在可见窗口里自己做，agent 只观察。
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const READY_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 20_000;
const MAX_SCREENSHOT_BYTES = 1_500_000;
const MAX_EVAL_CHARS = 4_000;
const MAX_TEXT_CHARS = 20_000;

export type ExternalBrowserMode = "off" | "launched" | "attached";

export interface ExternalPage {
  targetId: string;
  title: string;
  url: string;
  attached: boolean;
}

export interface ExternalBrowserStatus {
  mode: ExternalBrowserMode;
  port: number | null;
  browser: string | null;
  profile: string | null;
  pages: ExternalPage[];
  note: string;
}

export interface ExternalSnapshot {
  targetId: string;
  title: string;
  url: string;
  text: string;
  truncated: boolean;
}

interface CdpTarget {
  id?: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * 只读表达式守门。允许属性读取和比较（document.title、location.href === "..."），
 * 拒绝赋值、调用、new、语句块。比较里的 == / === / != 不算赋值。
 */
export function isReadOnlyExpression(expression: string): boolean {
  const value = expression.trim();
  if (!value || value.length > MAX_EVAL_CHARS) return false;
  if (/[;{}]|=>|\bnew\b|\bawait\b|\bimport\b|\bfunction\b/.test(value)) return false;
  const withoutCompare = value.replace(/[!=]==?/g, "");
  if (/=/.test(withoutCompare)) return false;
  if (/\(/.test(value)) return false;
  return true;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function isAllowedExternalUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 外部浏览器二进制候选。测试可注入，生产按平台探测。 */
export function browserBinaryCandidates(platform = process.platform): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
  }
  if (platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    return roots.flatMap((root) => [
      path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    ]);
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

export function findBrowserBinary(exists: (file: string) => boolean = fs.existsSync): string | null {
  for (const file of browserBinaryCandidates()) {
    if (file && exists(file)) return file;
  }
  return null;
}

/** 不走环境代理。CDP 只在回环上，代理会把 127.0.0.1 送出去。 */
function loopbackFetch(url: string, timeoutMs: number): Promise<string> {
  const parsed = new URL(url);
  if (!isLoopbackHost(parsed.hostname)) {
    return Promise.reject(new Error("external browser CDP must stay on loopback"));
  }
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" }).then(async (response) => {
    if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
    return response.text();
  });
}

class PageSession {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  constructor(readonly socketUrl: string) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const ws = await this.ensure();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("CDP session closed"));
    }
    this.pending.clear();
    this.ws?.close();
    this.ws = null;
  }

  private ensure(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    const parsed = new URL(this.socketUrl);
    if (parsed.protocol !== "ws:" || !isLoopbackHost(parsed.hostname)) {
      return Promise.reject(new Error("refusing non-loopback CDP websocket"));
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.socketUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("CDP websocket handshake timed out"));
      }, 8_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve(ws);
      });
      ws.addEventListener("message", (event) => this.onMessage(String(event.data)));
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket failed"));
      });
      ws.addEventListener("close", () => {
        if (this.ws === ws) this.ws = null;
      });
    });
  }

  private onMessage(raw: string): void {
    let frame: {
      id?: number;
      result?: unknown;
      error?: { message?: string };
      method?: string;
      params?: { message?: string; sessionId?: string };
    };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      return;
    }
    if (frame.id === undefined) return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.error) pending.reject(new Error(frame.error.message ?? "CDP error"));
    else pending.resolve(frame.result);
  }
}

export class ExternalBrowser {
  private mode: ExternalBrowserMode = "off";
  private port: number | null = null;
  private browserPath: string | null = null;
  private profile: string | null = null;
  private child: ChildProcess | null = null;
  private owned = false;
  private browserSocket: PageSession | null = null;
  private readonly pages = new Map<string, PageSession>();

  constructor(private readonly rootDir: string) {}

  status(): ExternalBrowserStatus {
    return {
      mode: this.mode,
      port: this.port,
      browser: this.browserPath,
      profile: this.profile,
      pages: [],
      note:
        this.mode === "off"
          ? "外部浏览器未连接。launch 开专用窗口，或 attach 到用户已开调试端口的 Chrome。"
          : this.mode === "attached"
            ? "已附着到用户自己打开的调试浏览器，不会关闭它。"
            : "专用 profile 窗口由 Cortex 拉起，与日常 Chrome 登录态隔离。",
    };
  }

  async statusWithPages(): Promise<ExternalBrowserStatus> {
    const base = this.status();
    if (!this.port) return base;
    try {
      base.pages = await this.listPages();
    } catch (error) {
      base.note = `CDP 不可达：${(error as Error).message}`;
      this.mode = "off";
      this.port = null;
    }
    return base;
  }

  /**
   * 拉起专用 profile 的可见窗口。不抢用户日常 Chrome。
   * 重复调用复用已有窗口。
   */
  async launch(): Promise<ExternalBrowserStatus> {
    if (this.mode === "launched" && this.port && (await this.ping())) return this.statusWithPages();
    if (this.mode === "attached") {
      throw new Error("already attached to a user browser; detach before launch");
    }
    const binary = findBrowserBinary();
    if (!binary) throw new Error("未找到 Chrome/Edge/Chromium。安装其中之一后再 launch。");
    const port = await pickFreePort();
    const profile = path.join(this.rootDir, "external-profile");
    fs.mkdirSync(profile, { recursive: true });
    const stderr: Buffer[] = [];
    const child = spawn(
      binary,
      [
        `--remote-debugging-port=${port}`,
        "--remote-allow-origins=*",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], detached: true },
    );
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8) stderr.push(chunk);
    });
    child.unref();
    // Chrome 在 macOS 上常把启动进程交出去，原 pid 会退出，窗口还在。
    // 不能把这次退出当成“浏览器没了”，否则随后的操作会报未连接。
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      this.owned = false;
    });
    const announced = () => Buffer.concat(stderr).toString("utf8").match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+/)?.[0];
    try {
      await waitReady(port, READY_TIMEOUT_MS, () => Buffer.concat(stderr).toString("utf8"));
      const browserWs = announced();
      if (browserWs) this.browserSocket = new PageSession(browserWs);
    } catch (error) {
      const detail = Buffer.concat(stderr).toString("utf8").trim().slice(0, 240);
      this.child = child;
      this.owned = true;
      this.killOwned();
      throw new Error(`${(error as Error).message}${detail ? `; chrome: ${detail}` : ""}`);
    }
    this.child = child;
    this.owned = true;
    this.mode = "launched";
    this.port = port;
    this.browserPath = binary;
    this.profile = profile;
    return this.statusWithPages();
  }

  /**
   * 附着到用户已经用 --remote-debugging-port 打开的浏览器。
   * 不启动、不关闭那个进程，也不读写它的 profile 目录。
   */
  async attach(port: number): Promise<ExternalBrowserStatus> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid CDP port");
    if (this.owned) await this.closeOwned();
    await waitReady(port, 3_000);
    const version = JSON.parse(await loopbackFetch(`http://127.0.0.1:${port}/json/version`, 3_000)) as {
      webSocketDebuggerUrl?: string;
    };
    if (version.webSocketDebuggerUrl) this.browserSocket = new PageSession(version.webSocketDebuggerUrl);
    this.mode = "attached";
    this.port = port;
    this.owned = false;
    this.child = null;
    this.browserPath = null;
    this.profile = null;
    return this.statusWithPages();
  }

  async detach(): Promise<{ closed: boolean }> {
    this.closePages();
    if (this.owned) await this.closeOwned();
    this.markOff();
    return { closed: true };
  }

  async listPages(): Promise<ExternalPage[]> {
    const targets = await this.targets();
    return targets
      .filter((target) => target.type === "page" && target.id)
      .map((target) => ({
        targetId: target.id as string,
        title: target.title ?? "",
        url: target.url ?? "",
        attached: this.pages.has(target.id as string),
      }));
  }

  async open(url: string): Promise<ExternalPage> {
    this.assertHttp(url);
    const created = await this.requireBrowserSocket().call<{ targetId?: string }>("Target.createTarget", { url });
    if (!created.targetId) throw new Error("browser did not return a page target");
    return { targetId: created.targetId, title: "", url, attached: false };
  }

  async navigate(targetId: string, url: string): Promise<ExternalSnapshot> {
    this.assertHttp(url);
    const session = await this.sessionFor(targetId);
    await session.call("Page.navigate", { url });
    await this.waitLoad(session);
    return this.snapshot(targetId);
  }

  async snapshot(targetId: string): Promise<ExternalSnapshot> {
    const session = await this.sessionFor(targetId);
    const info = await session.call<{ result?: { value?: { title?: string; url?: string; text?: string } } }>(
      "Runtime.evaluate",
      {
        expression: `(() => ({ title: document.title, url: location.href, text: (document.body && document.body.innerText || "").replace(/\\s+/g, " ").trim().slice(0, ${MAX_TEXT_CHARS}) }))()`,
        returnByValue: true,
      },
    );
    const value = info.result?.value ?? {};
    const text = String(value.text ?? "");
    return {
      targetId,
      title: String(value.title ?? ""),
      url: String(value.url ?? ""),
      text,
      truncated: text.length >= MAX_TEXT_CHARS,
    };
  }

  async click(targetId: string, selector: string): Promise<{ clicked: boolean }> {
    const safe = cssLiteral(selector);
    const session = await this.sessionFor(targetId);
    const result = await session.call<{ result?: { value?: boolean } }>("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${safe}); if (!el) return false; el.click(); return true; })()`,
      returnByValue: true,
    });
    if (result.result?.value !== true) throw new Error(`no element matches ${selector}`);
    return { clicked: true };
  }

  async type(targetId: string, selector: string, text: string): Promise<{ typed: boolean }> {
    if (text.length > 8_000) throw new Error("text too long");
    const safe = cssLiteral(selector);
    const session = await this.sessionFor(targetId);
    const result = await session.call<{ result?: { value?: string } }>("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${safe}); if (!el) return "missing"; const tag = el.tagName; if (el instanceof HTMLInputElement && (el.type === "password" || el.autocomplete === "one-time-code")) return "secret"; return tag; })()`,
      returnByValue: true,
    });
    const kind = result.result?.value;
    if (kind === "missing") throw new Error(`no element matches ${selector}`);
    if (kind === "secret") throw new Error("refusing to type into a password or one-time-code field");
    await session.call("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${safe}); el.focus(); })()`,
    });
    for (const ch of text) {
      await session.call("Input.dispatchKeyEvent", { type: "keyDown", text: ch, key: ch });
      await session.call("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
    }
    return { typed: true };
  }

  async press(targetId: string, key: string): Promise<{ pressed: boolean }> {
    if (!/^[A-Za-z0-9]$/.test(key) && !["Enter", "Tab", "Escape", "Backspace"].includes(key)) {
      throw new Error("unsupported key");
    }
    const session = await this.sessionFor(targetId);
    const params = key.length === 1
      ? { type: "keyDown", text: key, key }
      : { type: "keyDown", key, windowsVirtualKeyCode: key === "Enter" ? 13 : key === "Tab" ? 9 : key === "Escape" ? 27 : 8 };
    await session.call("Input.dispatchKeyEvent", params);
    await session.call("Input.dispatchKeyEvent", { type: "keyUp", key });
    return { pressed: true };
  }

  async scroll(targetId: string, deltaY: number): Promise<{ scrolled: boolean }> {
    if (!Number.isFinite(deltaY) || Math.abs(deltaY) > 30_000) throw new Error("deltaY out of range");
    const session = await this.sessionFor(targetId);
    await session.call("Runtime.evaluate", {
      expression: `window.scrollBy(0, ${Math.trunc(deltaY)})`,
    });
    return { scrolled: true };
  }

  async evaluate(targetId: string, expression: string): Promise<{ value: unknown }> {
    if (!isReadOnlyExpression(expression)) {
      throw new Error("evaluate is read-only on the external browser; use click/type or the in-app browser");
    }
    const session = await this.sessionFor(targetId);
    const result = await session.call<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: `(${expression})`,
      returnByValue: true,
    });
    return { value: result.result?.value ?? null };
  }

  async screenshot(targetId: string): Promise<{ imageBase64: string; mime: "image/jpeg" }> {
    const session = await this.sessionFor(targetId);
    const shot = await session.call<{ data?: string }>("Page.captureScreenshot", {
      format: "jpeg",
      quality: 60,
      fromSurface: true,
    });
    const data = shot.data ?? "";
    if (Buffer.byteLength(data, "utf8") > MAX_SCREENSHOT_BYTES) {
      throw new Error("screenshot exceeds 1.5MB; narrow the page or use snapshot");
    }
    return { imageBase64: data, mime: "image/jpeg" };
  }

  shutdown(): void {
    this.closePages();
    this.killOwned();
    this.markOff();
  }

  private requirePort(): number {
    if (!this.port || this.mode === "off") throw new Error("external browser is not connected; launch or attach first");
    return this.port;
  }

  private assertHttp(url: string): void {
    if (!isAllowedExternalUrl(url)) throw new Error("external browser only navigates to http(s) URLs");
  }

  private async ping(): Promise<boolean> {
    if (!this.port) return false;
    try {
      await waitReady(this.port, 800);
      return true;
    } catch {
      return false;
    }
  }

  private requireBrowserSocket(): PageSession {
    this.requirePort();
    if (!this.browserSocket) throw new Error("external browser socket is not open; launch or attach again");
    return this.browserSocket;
  }

  private async targets(): Promise<CdpTarget[]> {
    const listed = await this.requireBrowserSocket().call<{
      targetInfos?: Array<{ targetId?: string; type?: string; title?: string; url?: string }>;
    }>("Target.getTargets");
    return (listed.targetInfos ?? []).map((target) => ({
      id: target.targetId,
      type: target.type,
      title: target.title,
      url: target.url,
    }));
  }

  private async sessionFor(targetId: string): Promise<PageSession> {
    const existing = this.pages.get(targetId);
    if (existing) return existing;
    const known = (await this.targets()).some((item) => item.id === targetId && item.type === "page");
    if (!known) throw new Error(`unknown external page: ${targetId}`);
    const port = this.requirePort();
    const wsUrl = `ws://127.0.0.1:${port}/devtools/page/${targetId}`;
    const session = new PageSession(wsUrl);
    this.pages.set(targetId, session);
    return session;
  }

  private async waitLoad(session: PageSession): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 12_000) {
      const result = await session.call<{ result?: { value?: string } }>("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      });
      if (result.result?.value === "complete" || result.result?.value === "interactive") return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  private closePages(): void {
    for (const session of this.pages.values()) session.close();
    this.pages.clear();
    this.browserSocket?.close();
    this.browserSocket = null;
  }

  private killOwned(): void {
    const child = this.child;
    this.child = null;
    this.owned = false;
    if (!child?.pid) return;
    // Chrome 主进程会吞 SIGTERM，专用窗口必须杀进程组，否则 node 会等它退出。
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已经退出 */
      }
    }
  }

  private async closeOwned(): Promise<void> {
    this.killOwned();
  }

  private markOff(): void {
    this.closePages();
    this.mode = "off";
    this.port = null;
    this.owned = false;
    this.child = null;
  }
}

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitReady(port: number, timeoutMs = READY_TIMEOUT_MS, stderr?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "not ready";
  while (Date.now() < deadline) {
    const announced = stderr?.().match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+/);
    if (announced) {
      try {
        await pingBrowserSocket(announced[0]);
        return;
      } catch (error) {
        last = (error as Error).message;
      }
    }
    try {
      await loopbackFetch(`http://127.0.0.1:${port}/json/version`, 800);
      return;
    } catch (error) {
      last = (error as Error).message;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`Chrome CDP not ready on 127.0.0.1:${port} (${last})`);
}

function pingBrowserSocket(wsUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("browser socket timed out"));
    }, 1_500);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      ws.close();
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("browser socket failed"));
    });
  });
}

function cssLiteral(selector: string): string {
  if (!selector || selector.length > 500 || /[\u0000-\u001f]/.test(selector)) {
    throw new Error("invalid selector");
  }
  return JSON.stringify(selector);
}

export function defaultExternalBrowserRoot(): string {
  return path.join(os.homedir(), ".cortex", "external-browser");
}
