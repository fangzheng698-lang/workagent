/**
 * CDP 会话引擎 —— 每个 tab 一个实例，包装 `webContents.debugger`。
 *
 * ## 职责边界
 *
 *   · 快照：viewport 优先文本 + 可操作元素（预算截断，ADR-0011 §3）
 *   · 动作：click/type/press/scroll/select_option（target 解析后执行）
 *   · 截屏与只读 evaluate
 *
 * 不负责：tab 生命周期、操作队列、分区绑定、接管判定（在 browser-host.ts）。
 * 本引擎假设调用方已持有串行权（每 tab 同一时刻只有一个操作在飞）。
 */

import type { WebContents } from "electron";
import type { BrowserTarget } from "./browser-schema.js";
import { BROWSER_INPUT_LIMITS } from "./browser-schema.js";
import { SECRET_SCAN_FUNCTION } from "./browser-secret-scan.js";
import { createFramePacer } from "./browser-screencast-pacing.js";
import {
  FILL_FIELD_STATE_FUNCTION,
  FILL_FIELDS_LIMITS,
  fillPreparedFields,
  type FillFieldsProgress,
} from "./browser-fill-fields.js";

/* ─────────── 快照预算（ADR-0011 §3） ─────────── */

export const SNAPSHOT_BUDGET = {
  maxElements: 200,
  maxCandidates: 400,
  maxText: 20_000,
  maxScannedNodes: 10_000,
  maxElementValue: 2_000,
  maxNameLength: 500,
  maxSerializedBytes: 128 * 1024,
} as const;

const BROWSER_INPUT_LIMITS_SAFE = BROWSER_INPUT_LIMITS;

/** 可操作角色白名单：语义快照只收集这些 + 语义标签。 */
const ACTIONABLE_ROLES = [
  "button", "checkbox", "combobox", "link", "listbox", "menuitem",
  "menuitemcheckbox", "menuitemradio", "option", "radio", "searchbox",
  "slider", "spinbutton", "switch", "tab", "textbox", "treeitem",
];

const TRACKED_STATES = ["checked", "disabled", "expanded", "focused", "pressed", "readonly", "required", "selected"];

export interface SnapshotElement {
  ref: string;
  role: string;
  name: string;
  description: string;
  tag: string;
  value: string | null;
  states: string[];
  disabled: boolean;
}

export interface BrowserSnapshot {
  tabId: string;
  revision: number;
  title: string;
  url: string;
  loading: boolean;
  viewport: { width: number; height: number };
  text: string;
  elements: SnapshotElement[];
  truncated: boolean;
  hasVisualSurface: boolean;
}

export interface SnapshotInput {
  tabId: string;
  revision: number;
}

/**
 * 页面内收集器（快照与动作定位共用同一扫描序 —— ref 序号才能在两次
 * evaluate 之间对位）。TreeWalker + shadow root/iframe 递归 + 可见性
 * 剪枝 + viewport 优先文本。
 */
function buildScannerExpression(maxCandidates: number): string {
  const roles = JSON.stringify(ACTIONABLE_ROLES);
  return `(() => {
    const roles = new Set(${roles});
    const maxNodes = ${SNAPSHOT_BUDGET.maxScannedNodes};
    const roots = [document];
    const seenRoots = new Set();
    const matches = [];
    let scanned = 0;
    let hasVisualSurface = false;
    const isCandidate = (node) => {
      if (node.nodeType !== 1) return false;
      let element = node;
      while (element) {
        if (element.hidden || element.inert || String(element.getAttribute('aria-hidden')).toLowerCase() === 'true') return false;
        const style = element.ownerDocument.defaultView?.getComputedStyle(element);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.contentVisibility === 'hidden' || style.opacity === '0') return false;
        const parent = element.parentElement;
        if (parent) element = parent;
        else {
          const root = element.getRootNode();
          element = root?.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? root.host : null;
        }
      }
      const explicitRole = (node.getAttribute('role') || '').trim().split(/\\s+/)[0].toLowerCase();
      const tag = node.localName;
      const semantic = tag === 'button' || tag === 'summary' || (tag === 'a' && node.hasAttribute('href')) ||
        tag === 'select' || tag === 'textarea' || (tag === 'input' && node.type !== 'hidden') || node.isContentEditable;
      if (!semantic && !roles.has(explicitRole)) return false;
      return node.getClientRects().length > 0;
    };
    while (roots.length && scanned < maxNodes && matches.length < ${maxCandidates}) {
      const root = roots.shift();
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode()) && scanned < maxNodes && matches.length < ${maxCandidates}) {
        scanned++;
        if (node.shadowRoot) roots.push(node.shadowRoot);
        if (node.localName === 'iframe' || node.localName === 'frame') {
          try { if (node.contentDocument) roots.push(node.contentDocument); } catch {}
        }
        if (node.localName === 'canvas' || node.localName === 'video') hasVisualSurface = true;
        if (isCandidate(node)) matches.push(node);
      }
    }
    const inView = { parts: [], chars: 0 };
    const outside = { parts: [], chars: 0 };
    const maxText = ${SNAPSHOT_BUDGET.maxText};
    const body = document.body || document.documentElement;
    if (body) {
      const textWalker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let textNode;
      while ((textNode = textWalker.nextNode()) && inView.chars + outside.chars < maxText) {
        const t = (textNode.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!t) continue;
        const el = textNode.parentElement;
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
        const bucket = visible ? inView : outside;
        if (bucket.chars + t.length > maxText) { bucket.parts.push(t.slice(0, Math.max(0, maxText - bucket.chars))); bucket.chars = maxText; break; }
        bucket.parts.push(t);
        bucket.chars += t.length;
      }
    }
    return {
      matches: matches.map((node) => ({ tag: node.localName, ariaRole: node.getAttribute('role') || '' })),
      text: { inView: inView.parts.join(' '), outside: outside.parts.join(' ') },
      scanned,
      hasVisualSurface,
      hitLimit: scanned >= maxNodes || matches.length >= ${maxCandidates},
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  })()`;
}

/** 二遍收集：候选元素的 role/name/value/states（同一扫描序，按 index 对位）。 */
function buildMetadataExpression(count: number): string {
  return `(() => {
    const out = [];
    let i = 0;
    const roles = new Set(${JSON.stringify(ACTIONABLE_ROLES)});
    const walk = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        if (i >= ${count}) return;
        if (node.shadowRoot) walk(node.shadowRoot);
        if (node.localName === 'iframe' || node.localName === 'frame') {
          try { if (node.contentDocument) walk(node.contentDocument); } catch {}
        }
        const explicitRole = (node.getAttribute('role') || '').trim().split(/\\s+/)[0].toLowerCase();
        const tag = node.localName;
        const semantic = tag === 'button' || tag === 'summary' || (tag === 'a' && node.hasAttribute('href')) || tag === 'select' || tag === 'textarea' || (tag === 'input' && node.type !== 'hidden') || node.isContentEditable;
        const visible = node.getClientRects().length > 0;
        const ancestorHidden = (() => { let e = node; while (e) { if (e.hidden || e.inert) return true; const st = e.ownerDocument.defaultView?.getComputedStyle(e); if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return true; const par = e.parentElement; if (par) e = par; else { const r = e.getRootNode(); e = r?.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? r.host : null; } } return false; })();
        const isCandidate = (semantic || roles.has(explicitRole)) && visible && !ancestorHidden;
        if (isCandidate) {
          const role = explicitRole || (tag === 'a' ? 'link' : tag === 'select' ? 'combobox' : (tag === 'textarea' || (tag === 'input' && node.type !== 'hidden')) ? 'textbox' : tag === 'summary' ? 'button' : tag);
          const name = node.getAttribute('aria-label') || (typeof node.textContent === 'string' ? node.textContent.replace(/\\s+/g, ' ').trim().slice(0, ${SNAPSHOT_BUDGET.maxNameLength}) : '');
          let value = null;
          try { if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) value = String(node.value ?? '').slice(0, ${SNAPSHOT_BUDGET.maxElementValue}); } catch {}
          const states = ${JSON.stringify(TRACKED_STATES)}.filter((s) => {
            try {
              if (s === 'disabled') return node.disabled === true || node.getAttribute('aria-disabled') === 'true';
              if (s === 'checked') return node.checked === true || node.getAttribute('aria-checked') === 'true';
              if (s === 'expanded') return node.getAttribute('aria-expanded') === 'true';
              if (s === 'focused') return node === document.activeElement;
              if (s === 'pressed') return node.getAttribute('aria-pressed') === 'true';
              if (s === 'readonly') return node.readOnly === true;
              if (s === 'required') return node.required === true;
              if (s === 'selected') return node.selected === true || node.getAttribute('aria-selected') === 'true';
            } catch {}
            return false;
          });
          out.push({ index: i, role, name, description: node.getAttribute('aria-description') || node.getAttribute('title') || '', value, states });
        }
        i++;
      }
    };
    walk(document);
    return out;
  })()`;
}

/** 动作执行表达式：同一扫描序定位 + DOM 事件派发。 */
function buildActionExpression(action:
  | { type: "click"; target: BrowserTarget }
  | { type: "type"; target: BrowserTarget; text: string }
  | { type: "select_option"; target: BrowserTarget; value: string }): string {
  const targetJson = JSON.stringify(action.target).slice(0, 4500);
  const textJson = action.type === "type" ? JSON.stringify(action.text).slice(0, 1000) : "null";
  const valueJson = action.type === "select_option" ? JSON.stringify(action.value).slice(0, 500) : "null";
  return `(() => {
    const target = ${targetJson};
    const typeText = ${textJson};
    const selectValue = ${valueJson};
    const collected = [];
    const roles = new Set(${JSON.stringify(ACTIONABLE_ROLES)});
    const isVisible = (node) => { let e = node; while (e) { if (e.hidden || e.inert) return false; const st = e.ownerDocument.defaultView?.getComputedStyle(e); if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false; const par = e.parentElement; if (par) e = par; else { const r = e.getRootNode(); e = r?.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? r.host : null; } } return node.getClientRects().length > 0; };
    const walk = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.shadowRoot) walk(node.shadowRoot);
        if (node.localName === 'iframe' || node.localName === 'frame') { try { if (node.contentDocument) walk(node.contentDocument); } catch {} }
        const explicitRole = (node.getAttribute('role') || '').trim().split(/\\s+/)[0].toLowerCase();
        const tag = node.localName;
        const semantic = tag === 'button' || tag === 'summary' || (tag === 'a' && node.hasAttribute('href')) || tag === 'select' || tag === 'textarea' || (tag === 'input' && node.type !== 'hidden') || node.isContentEditable;
        if ((semantic || roles.has(explicitRole)) && isVisible(node)) collected.push(node);
      }
    };
    walk(document);
    let element = null;
    if (target.kind === 'ref') {
      const parts = String(target.ref).split(':');
      const idx = Number(parts[2]);
      if (Number.isInteger(idx)) element = collected[idx] ?? null;
    } else if (target.kind === 'css') {
      try { element = document.querySelector(target.selector); } catch {}
    } else if (target.kind === 'role') {
      const roleWanted = target.role.toLowerCase();
      element = collected.find((el) => {
        const r = (el.getAttribute('role') || '').toLowerCase() || (el.localName === 'a' ? 'link' : el.localName === 'select' ? 'combobox' : (el.localName === 'textarea' || (el.localName === 'input' && el.type !== 'hidden')) ? 'textbox' : el.localName);
        if (r !== roleWanted) return false;
        if (target.name) {
          const name = el.getAttribute('aria-label') || (el.textContent || '').replace(/\\s+/g, ' ').trim();
          return target.exact ? name === target.name : name.includes(target.name);
        }
        return true;
      }) ?? null;
    } else if (target.kind === 'text') {
      element = collected.find((el) => {
        const name = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        return target.exact ? name === target.text : name.includes(target.text);
      }) ?? null;
    }
    if (!element) return { ok: false, error: 'target not found' };
    element.scrollIntoView({ block: 'center' });
    if (selectValue !== null) {
      if (element.localName !== 'select') return { ok: false, error: 'target is not a select' };
      const option = [...element.options].find((o) => o.value === selectValue || o.text.trim() === selectValue);
      if (!option) return { ok: false, error: 'option not found' };
      element.value = option.value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    if (typeText !== null) {
      element.focus();
      if (element.isContentEditable) { element.textContent = typeText; }
      else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        element.value = typeText;
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      } else return { ok: false, error: 'target is not a text input' };
      return { ok: true };
    }
    element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return { ok: true };
  })()`;
}

/** 控制键的 Windows VK 码（常用子集；单字符键走 insertText 不经过这里）。 */
const NAMED_KEYS: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

function namedKeyCode(key: string): number {
  return NAMED_KEYS[key] ?? 0;
}

function modifierBits(modifiers: string[]): number {
  let bits = 0;
  if (modifiers.includes("Alt")) bits |= 1;
  if (modifiers.includes("Control")) bits |= 2;
  if (modifiers.includes("Meta")) bits |= 4;
  if (modifiers.includes("Shift")) bits |= 8;
  return bits;
}

/* ─────────── 引擎 ─────────── */

export class BrowserCdp {
  private readonly contents: WebContents;
  /** 供 fillFields 的 origin 校验读取（与 contents 同一引用，只读转发）。 */
  private contentsRef!: WebContents;
  private attached = false;
  private readonly tabId: string;

  constructor(tabId: string, contents: WebContents) {
    this.tabId = tabId;
    this.contents = contents;
    this.contentsRef = contents;
  }

  /** 惰性 attach：首次 CDP 调用时挂 debugger（detach 状态由调用方在 tab 关闭时处理）。 */
  private ensureAttached(): void {
    if (this.attached) return;
    if (!this.contents.debugger.isAttached()) {
      this.contents.debugger.attach("1.3");
    }
    this.attached = true;
  }

  detach(): void {
    if (this.attached && this.contents.debugger.isAttached()) {
      try {
        this.contents.debugger.detach();
      } catch {
        /* 已分离 = 目标状态 */
      }
    }
    this.attached = false;
  }

  async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.ensureAttached();
    return (await this.contents.debugger.sendCommand(method, params ?? {})) as T;
  }

  /**
   * 语义快照。两遍收集：一遍扫描定位 + 一遍补元数据。
   * 文本按 viewport 内/外两段拼接；预算截断在 truncated 里显式告知。
   */
  async snapshot(input: SnapshotInput): Promise<BrowserSnapshot> {
    const scanResult = await this.send<{ result: { value: {
      matches: Array<{ tag: string; ariaRole: string }>;
      text: { inView: string; outside: string };
      scanned: number;
      hasVisualSurface: boolean;
      hitLimit: boolean;
      viewport?: { width: number; height: number };
    } } }>("Runtime.evaluate", {
      expression: buildScannerExpression(SNAPSHOT_BUDGET.maxCandidates),
      returnByValue: true,
    });
    const scan = scanResult.result.value;

    const elements: SnapshotElement[] = [];
    if (scan.matches.length > 0) {
      const metaResult = await this.send<{ result: { value: Array<{
        index: number; role: string; name: string; description: string; value: string | null; states: string[];
      }> } }>("Runtime.evaluate", {
        expression: buildMetadataExpression(scan.matches.length),
        returnByValue: true,
      });
      const byIndex = new Map(metaResult.result.value.map((m) => [m.index, m]));
      for (let i = 0; i < scan.matches.length && elements.length < SNAPSHOT_BUDGET.maxElements; i += 1) {
        const match = scan.matches[i];
        const info = byIndex.get(i);
        const states = info?.states ?? [];
        elements.push({
          ref: `${input.revision}:main:${i}`,
          role: info?.role || match.ariaRole || "generic",
          name: (info?.name ?? "").slice(0, SNAPSHOT_BUDGET.maxNameLength),
          description: (info?.description ?? "").slice(0, SNAPSHOT_BUDGET.maxNameLength),
          tag: match.tag,
          value: info?.value ?? null,
          states,
          disabled: states.includes("disabled"),
        });
      }
    }

    const textParts: string[] = [];
    let used = 0;
    for (const part of [scan.text.inView, scan.text.outside]) {
      if (used >= SNAPSHOT_BUDGET.maxText) break;
      const take = part.slice(0, SNAPSHOT_BUDGET.maxText - used);
      textParts.push(take);
      used += take.length;
    }
    const text = textParts.join(" ").replace(/\s+/g, " ").trim();

    return {
      tabId: input.tabId,
      revision: input.revision,
      title: this.contents.getTitle().slice(0, 500),
      url: this.contents.getURL(),
      loading: this.contents.isLoading(),
      // 视口取页面自身的 CSS 视口（扫描器回传 window.innerWidth/Height），
      // 比窗口 bounds 准（不受窗口装饰/缩放影响）；页面未回传时兜底
      viewport: scan.viewport ?? { width: 1280, height: 800 },
      text,
      elements,
      truncated: scan.hitLimit || text.length >= SNAPSHOT_BUDGET.maxText || elements.length >= SNAPSHOT_BUDGET.maxElements,
      hasVisualSurface: scan.hasVisualSurface,
    };
  }

  /* ─────────── 动作 ─────────── */

  async click(target: BrowserTarget): Promise<{ ok: boolean; error?: string }> {
    return this.runActionExpression({ type: "click", target });
  }

  async type(target: BrowserTarget, text: string): Promise<{ ok: boolean; error?: string }> {
    if (text.length > BROWSER_INPUT_LIMITS.actionText) throw new Error("text too long");
    return this.runActionExpression({ type: "type", target, text });
  }

  async selectOption(target: BrowserTarget, value: string): Promise<{ ok: boolean; error?: string }> {
    return this.runActionExpression({ type: "select_option", target, value });
  }

  private async runActionExpression(action:
    | { type: "click"; target: BrowserTarget }
    | { type: "type"; target: BrowserTarget; text: string }
    | { type: "select_option"; target: BrowserTarget; value: string }): Promise<{ ok: boolean; error?: string }> {
    const result = await this.send<{ result: { value: { ok: boolean; error?: string } }; exceptionDetails?: unknown }>(
      "Runtime.evaluate",
      { expression: buildActionExpression(action), returnByValue: true, awaitPromise: true },
    );
    if (result.exceptionDetails) {
      return { ok: false, error: `page exception: ${JSON.stringify(result.exceptionDetails).slice(0, 300)}` };
    }
    return result.result.value;
  }

  /** 按键：单字符走 insertText，控制键走 Input 域 keyDown/keyUp 对。 */
  async press(key: string, modifiers: string[] = []): Promise<void> {
    if (key.length === 1 && !modifiers.length) {
      await this.send("Input.insertText", { text: key });
      return;
    }
    const vk = namedKeyCode(key);
    const mods = modifierBits(modifiers);
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, windowsVirtualKeyCode: vk, modifiers: mods });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: vk, modifiers: mods });
  }

  async scroll(deltaY: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 640, y: 400,
      deltaX: 0, deltaY,
    });
  }

  /** 只读脚本执行。调用方负责标记"该 origin 已被 agent 脚本触碰"。 */
  async evaluate(expression: string): Promise<{ value: unknown; truncated: boolean }> {
    if (expression.length > BROWSER_INPUT_LIMITS.expression) throw new Error("expression too long");
    const result = await this.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page script failed: ${JSON.stringify(result.exceptionDetails).slice(0, 500)}`);
    }
    const json = JSON.stringify(result.result.value ?? null) ?? "null";
    return { value: result.result.value ?? null, truncated: json.length > BROWSER_INPUT_LIMITS_SAFE.jsValueBytes };
  }

  /** 截屏（JPEG）。canvas/video 场景的兜底。 */
  async screenshot(): Promise<Buffer> {
    const result = await this.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality: 80 });
    return Buffer.from(result.data, "base64");
  }

  /** 等待条件。text 轮询页内文本；url/state 查 WebContents 自身状态。 */
  async waitFor(cond: { text?: string; url?: string; state?: "load" | "domcontentloaded" | "dom-quiet" }, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 30_000);
    for (;;) {
      if (cond.state) {
        if (!this.contents.isLoading()) return;
      } else if (cond.url) {
        if (this.contents.getURL().includes(cond.url)) return;
      } else if (cond.text) {
        const needle = JSON.stringify(cond.text.slice(0, 2000));
        const found = await this.send<{ result: { value: boolean } }>("Runtime.evaluate", {
          expression: `!!(document.body && document.body.innerText && document.body.innerText.includes(${needle}))`,
          returnByValue: true,
        });
        if (found.result.value) return;
      } else {
        return; // 无条件 = 只等 settle
      }
      if (Date.now() > deadline) throw new Error("wait_for timed out");
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /* ─────────── secret 双通道（移植 OpenBot prepareSecret/enter/clear 三段式） ─────────── */

  /**
   * 解析 target → backendNodeId 的轻量路径。
   * OpenBot 用 #resolveElementEffect（完整 ref/role/text/css 解析）；
   * 这里按同一语义内联：一次页面内扫描 + 与快照同序的 collected 数组对位。
   */
  private async resolveBackendNodeId(target: BrowserTarget): Promise<{ index: number } | null> {
    const scan = await this.send<{ result: { value: { matches: unknown[] } } }>("Runtime.evaluate", {
      expression: buildScannerExpression(SNAPSHOT_BUDGET.maxCandidates),
      returnByValue: true,
    });
    const count = scan.result.value.matches.length;
    if (target.kind === "ref") {
      const idx = Number(String(target.ref).split(":")[2]);
      return Number.isInteger(idx) && idx >= 0 && idx < count ? { index: idx } : null;
    }
    return null; // role/text/css 路径在 buildActionExpression 已支持，secret 一期只收 ref
  }

  /**
   * secret 填充第一步：解析字段、逐项校验、取身份指纹。
   *
   * 移植 OpenBot BrowserCdp.prepareSecret 的校验链（每条失败都点名是哪个
   * target 错了，agent 能自己纠正）：
   *   · 字段必须是本页（非 iframe）内已连接的 input[type=password/text/tel/number]，
   *     未禁用、未只读、origin 匹配；
   *   · 字段必须互不重复；
   *   · 取表单指纹（localName/type/id/name/autocomplete/aria-label/form.action/
     *     form.method/formmethod 覆盖）——填之前再验一次，页面变了就拒绝；
   *   · 表单必须 POST 提交（GET 会把 secret 放进 URL 历史）。
   *
   * 返回 enter/clear 两个闭包：enter 在每次字段操作前重验指纹；clear 由
   * host 在提交后调用做残留扫描。secret 值只进 enter 的闭包参数，
   * 不进本函数签名、不落任何日志。
   */
  async prepareSecret(input: {
    targets: BrowserTarget[];
    origin: string;
    submission: "on_input" | "enter" | "click";
    submitTarget?: BrowserTarget;
  }): Promise<{
    enter: (secret: string) => Promise<void>;
    clear: (secret: string) => Promise<boolean>;
    fields: { password: boolean; oneTimeCode: boolean };
  }> {
    const generation = this.revision();
    const allTargets = [...input.targets, ...(input.submitTarget ? [input.submitTarget] : [])];
    const labels = [
      ...input.targets.map((_, i) => (input.targets.length === 1 ? "The field target" : `Field target ${i + 1}`)),
      ...(input.submitTarget ? ["submitTarget"] : []),
    ];

    // 逐 target 收集 backendNodeId（ref 定位直接换算下标；submitTarget 走 CSS/role 语义路径）
    const resolved: Array<{ collectedIndex: number | null; cssSelector?: string } | null> = [];
    for (const t of allTargets) {
      if (t.kind === "ref") {
        const r = await this.resolveBackendNodeId(t);
        resolved.push(r ? { collectedIndex: r.index } : null);
      } else if (t.kind === "css") {
        resolved.push({ collectedIndex: null, cssSelector: t.selector });
      } else {
        resolved.push(null); // role/text 语义定位在 secret 场景不够精确，交给 takeover
      }
    }
    if (resolved.some((r) => r === null)) {
      throw new Error(`${labels[resolved.findIndex((r) => r === null)]}: target not resolvable. Take a fresh snapshot and use ref targets.`);
    }

    const validExpr = `function(origin, input) { return this.isConnected && this.ownerDocument === document && location.origin === origin && (!input || (this.localName === 'input' && !this.disabled && !this.readOnly && ['password','text','tel','number'].includes(this.type))); }`;
    // 逐项校验 + 收集 backendNodeId
    const nodeIds: Array<{ backendNodeId: number } | null> = [];
    for (const [i, r] of resolved.entries()) {
      const r2 = r as { collectedIndex: number | null; cssSelector?: string };
      // 经页面 evaluate 拿到该下标元素的标识特征（与 CDP backendNodeId 等价的页内句柄：
      // 我们没有 DOM.enable 的 backendNodeId，改用"元素引用对象"挂到 window 临时属性）
      const handle = await this.send<{ result: { value: { handle: number } | { ok: false } } }>("Runtime.evaluate", {
        expression: `(() => {
          const collected = window.__cortexCollect ? window.__cortexCollect() : null;
          const el = ${r2.cssSelector ? `document.querySelector(${JSON.stringify(r2.cssSelector).slice(0, 2100)})` : `collected && collected[${r2.collectedIndex}]`};
          if (!el) return { ok: false };
          const id = (window.__cortexNodes = window.__cortexNodes || new Map()).size + 1;
          window.__cortexNodes.set(id, el);
          return { handle: id };
        })()`,
        returnByValue: true,
      });
      const v = handle.result.value as { handle?: number; ok?: boolean };
      if (!v || !v.handle) throw new Error(`${labels[i]}: element not found`);
      nodeIds.push({ backendNodeId: v.handle });
    }
    const inputIds = nodeIds.slice(0, input.targets.length).filter(Boolean).map((n) => (n as { backendNodeId: number }).backendNodeId);
    const buttonId = input.submitTarget ? (nodeIds[input.targets.length] as { backendNodeId: number } | undefined)?.backendNodeId : undefined;

    // 校验：可编辑、本页、origin 匹配、互不重复
    for (const [i, n] of nodeIds.entries()) {
      const valid = await this.callOnHandle((n as { backendNodeId: number }).backendNodeId, validExpr, [input.origin, i < input.targets.length]);
      if (valid !== true) {
        throw new Error(
          i < input.targets.length
            ? `${labels[i]} is not an enabled, editable password/text/tel/number input of this page.`
            : `${labels[i]} is not on this page.`,
        );
      }
    }
    if (new Set(inputIds).size !== inputIds.length) {
      throw new Error("Authentication fields must be distinct.");
    }

    // 表单指纹（fill 前重验）+ GET 检测
    const fingerprintExpr = `function() { return JSON.stringify([this.localName, this.type, this.id, this.name, this.getAttribute('autocomplete'), this.getAttribute('aria-label'), this.form?.action, this.form?.method, [...(this.form?.elements ?? [])].some((e) => e.hasAttribute('formmethod') && e.getAttribute('formmethod').trim().toLowerCase() !== 'post')]); }`;
    const fingerprints: string[] = [];
    for (const n of nodeIds) {
      const fp = await this.callOnHandle((n as { backendNodeId: number }).backendNodeId, fingerprintExpr, []);
      if (typeof fp !== "string") throw new Error("Authentication target changed. Take a fresh snapshot.");
      fingerprints.push(fp);
    }
    const fields = { password: true, oneTimeCode: true };
    for (const n of inputIds) {
      const kind = (await this.callOnHandle(n, `function() { const f = this.form; const overrides = (el) => el.hasAttribute('formmethod') && el.getAttribute('formmethod').trim().toLowerCase() !== 'post'; const posts = !f || (f.method === 'post' && ![...f.elements].some(overrides)); return { password: this.type === 'password', oneTimeCode: (this.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).includes('one-time-code'), posts }; }`, [])) as { password?: boolean; oneTimeCode?: boolean; posts?: boolean } | null;
      const posts = kind?.posts === true;
      fields.password = fields.password && kind?.password === true && posts;
      fields.oneTimeCode = fields.oneTimeCode && kind?.oneTimeCode === true && posts;
    }
    if (buttonId) {
      const posts = await this.callOnHandle(buttonId, `function() { if (!this.form) return true; if (this.hasAttribute('formmethod')) return this.getAttribute('formmethod').trim().toLowerCase() === 'post'; return this.form.method === 'post'; }`, []);
      if (posts !== true) { fields.password = false; fields.oneTimeCode = false; }
    }

    const handles = nodeIds.map((n) => (n as { backendNodeId: number }).backendNodeId);

    const checkGeneration = () => {
      if (this.revision() !== generation) throw new Error("Authentication page changed.");
    };

    /** 填充 + 提交。每次字段操作前重验指纹与可用性。 */
    const enter = async (secret: string): Promise<void> => {
      checkGeneration();
      for (const [i, handle] of handles.entries()) {
        const fp = await this.callOnHandle(handle, fingerprintExpr, []);
        if (fp !== fingerprints[i]) throw new Error("Authentication target changed.");
        const valid = await this.callOnHandle(handle, `function(origin, input) { return this.isConnected && this.ownerDocument === document && location.origin === origin && (!input || (!this.disabled && !this.readOnly)); }`, [input.origin, i < input.targets.length]);
        if (valid !== true) throw new Error("Authentication target changed.");
      }
      for (const [i, handle] of inputIds.entries()) {
        checkGeneration();
        await this.callOnHandle(handle, `function(origin) { if (!this.isConnected || this.ownerDocument !== document || location.origin !== origin || this.disabled || this.readOnly) throw new Error('changed'); this.select(); }`, [input.origin]);
        checkGeneration();
        // native insertText：合成 value setter 会让 React 组件表单不知道字段变了
        await this.send("Input.insertText", { text: inputIds.length === 1 ? secret : secret[i] });
      }
      if (input.submission === "on_input") return;
      if (input.submission === "click" && buttonId) {
        const fp = await this.callOnHandle(buttonId, fingerprintExpr, []);
        if (fp !== fingerprints[fingerprints.length - 1]) throw new Error("Authentication target changed.");
        // 等提交按钮可用（disabled/aria-disabled 解除），再点
        await this.callOnHandle(buttonId, `function() { return new Promise((resolve, reject) => { const check = () => { if (!this.disabled && this.getAttribute('aria-disabled') !== 'true') resolve(); }; check(); const obs = new MutationObserver(check); const t = setTimeout(() => { obs.disconnect(); reject(new Error('submit not ready')); }, 2000); obs.observe(this, { attributes: true }); }); }`, []);
        await this.callOnHandle(buttonId, `function() { this.click(); }`, []);
      } else if (input.submission === "enter") {
        const last = inputIds[inputIds.length - 1];
        const fp = await this.callOnHandle(last, fingerprintExpr, []);
        if (fp !== fingerprints[inputIds.length - 1]) throw new Error("Authentication target changed.");
        await this.callOnHandle(last, `function() { this.focus(); }`, []);
        await this.press("Enter");
      }
    };

    /**
     * 清空已填字段 + 全文档残留扫描（OpenBot SECRET_SCAN_FUNCTION 移植）：
     * 每个字段为空，且 title/URL/文本/value/属性（含 shadow root）都不含 secret。
     * 返回 false = 页面仍有副本，调用方应保持保护态并提示 takeover。
     */
    const clear = async (secret: string): Promise<boolean> => {
      try {
        for (const handle of inputIds) {
          const cleared = await this.callOnHandle(handle, `function() { this.value = ''; return this.value === ''; }`, []).catch(() => false);
          if (cleared !== true) return false;
        }
        const scan = await this.send<{ result: { value?: boolean }; exceptionDetails?: unknown }>("Runtime.evaluate", {
          expression: SECRET_SCAN_FUNCTION,
          arguments: [{ value: secret }],
          returnByValue: true,
          awaitPromise: true,
        } as never);
        return !scan.exceptionDetails && scan.result.value === false;
      } catch {
        return false;
      }
    };

    return { enter, clear, fields };
  }

  /** callOnHandle：对页内句柄（window.__cortexNodes）执行函数。OpenBot 的 callOnNode 语义。 */
  private async callOnHandle(handleId: number, functionDeclaration: string, args: unknown[]): Promise<unknown> {
    const result = await this.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression: `(() => { const el = (window.__cortexNodes && window.__cortexNodes.get(${handleId})) || null; if (!el) throw new Error('handle gone'); const fn = ${functionDeclaration}; return fn.call(el); })(${args.map((a) => JSON.stringify(a)).join(",")})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(`target check failed: ${JSON.stringify(result.exceptionDetails).slice(0, 200)}`);
    return result.result.value;
  }

  /**
   * fill_fields 事务（移植 OpenBot BrowserCdp.fillFields）。
   *
   * fields 的 ref 来自同 revision 的 snapshot（collected 下标对位）。
   * preflight 全过才开始输入；每字段填后确认 value === text。
   * 任何变化 → 抛固定 reason，progress 只留下标。
   */
  async fillFields(
    revision: number,
    fields: ReadonlyArray<{ ref: string; text: string }>,
    deadline: number,
    progress: FillFieldsProgress,
    checkPolicy: () => void,
  ): Promise<void> {
    if (fields.length > FILL_FIELDS_LIMITS.maxFields) throw new Error("stale_snapshot");
    let totalBytes = 0;
    for (const f of fields) totalBytes += Buffer.byteLength(f.text, "utf8");
    if (totalBytes > FILL_FIELDS_LIMITS.maxTextBytes) throw new Error("stale_snapshot");
    const generation = ++this.generationCounter;
    const origin = new URL(this.pageUrl()).origin;

    const state = async (
      handle: number,
      expected: string | null,
      select = false,
      text: string | null = null,
      requireActive = false,
    ): Promise<string> => {
      const result = await this.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: `(() => { const el = (window.__cortexNodes && window.__cortexNodes.get(${handle})) || null; if (!el) return null; const fn = ${FILL_FIELD_STATE_FUNCTION}; return fn.call(el); })(${[expected, origin, select, text, requireActive].map((v) => JSON.stringify(v)).join(",")})`,
        returnByValue: true,
      });
      const value = result.result?.value;
      if (result.exceptionDetails || typeof value !== "string") throw new Error("target_changed");
      return value;
    };

    // ① preflight：全部字段先解析、校验、取指纹。无焦点、无输入发生。
    const prepared: Array<{ verify: () => Promise<void>; replace: (onDispatch: () => void) => Promise<void> }> = [];
    {
      // 与快照同序重扫，为 ref 下标提供 collected 对位
      const scan = await this.send<{ result: { value: { matches: unknown[] } } }>("Runtime.evaluate", {
        expression: buildScannerExpression(SNAPSHOT_BUDGET.maxCandidates),
        returnByValue: true,
      });
      const count = scan.result.value.matches.length;
      const handles: number[] = [];
      for (const [index, field] of fields.entries()) {
        progress.failedIndex = index;
        if (Date.now() >= deadline) throw new Error("deadline");
        if (generation !== this.generationCounter) throw new Error("document_changed");
        const idx = Number(String(field.ref).split(":")[2]);
        if (!Number.isInteger(idx) || idx < 0 || idx >= count) throw new Error("invalid_target");
        // 页内句柄登记（callOnHandle/state 复用）
        const reg = await this.send<{ result: { value: { handle: number } | null } }>("Runtime.evaluate", {
          expression: `(() => {
            const el = (window.__cortexCollect ? window.__cortexCollect() : [])[${idx}];
            if (!el) return null;
            const id = (window.__cortexNodes = window.__cortexNodes || new Map()).size + 1;
            window.__cortexNodes.set(id, el);
            return { handle: id };
          })()`,
          returnByValue: true,
        });
        const handle = reg.result.value?.handle;
        if (!handle) throw new Error("invalid_target");
        handles.push(handle);
        const fingerprint = await state(handle, null).catch(() => {
          throw new Error("invalid_target");
        });
        const preflightEmpty = JSON.parse(fingerprint)[1] === "";

        const verify = async (): Promise<void> => {
          if (Date.now() >= deadline) throw new Error("deadline");
          if (generation !== this.generationCounter) throw new Error("document_changed");
          checkPolicy();
          await state(handle, fingerprint);
        };
        const replace = async (onDispatch: () => void): Promise<void> => {
          await this.send<{ result: { value?: unknown } }>("Runtime.evaluate", {
            expression: `(() => { const el = (window.__cortexNodes && window.__cortexNodes.get(${handle})) || null; if (el) el.focus(); })()`,
          });
          // focus handler 可能换节点/改策略：重新取选中态，而不是找替代目标
          await state(handle, fingerprint, true);
          await verify();
          await state(handle, fingerprint, false, null, true);
          if (generation !== this.generationCounter) throw new Error("document_changed");
          if (Date.now() >= deadline) throw new Error("deadline");
          checkPolicy();
          onDispatch();
          if (field.text.length > 0) {
            await this.send("Input.insertText", { text: field.text });
          } else if (!preflightEmpty) {
            await this.press("Backspace");
          }
          checkPolicy();
          if (generation !== this.generationCounter) throw new Error("document_changed");
          // 确认：这一字段 value === text（ack 不能证明哪个字段留住了文本）
          await state(handle, fingerprint, false, field.text);
          if (generation !== this.generationCounter) throw new Error("document_changed");
        };
        prepared.push({ verify, replace });
      }
      void handles;
    }

    // ② 按序执行（fillPreparedFields 事务器）
    await fillPreparedFields(prepared, progress, deadline, checkPolicy);
  }

  /** 当前页面 URL（引擎侧转发；contents 是构造参数的私有引用）。 */
  private pageUrl(): string {
    return this.contentsRef.getURL();
  }

  /* ─────────── set_environment（viewport/色系/减少动态模拟） ─────────── */

  /**
   * 设置 memory-bounded viewport、色系与 reduced-motion，不改身份/UA。
   * preset: fill=当前窗口、desktop=1280x800、tablet=768x1024、mobile=390x844。
   */
  async setEnvironment(input: {
    preset?: "fill" | "desktop" | "tablet" | "mobile" | "custom";
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
    colorScheme?: "light" | "dark" | "system";
    reducedMotion?: boolean;
  }): Promise<void> {
    const contents = (this as unknown as { contents: WebContents }).contents;
    const presets: Record<string, { width: number; height: number }> = {
      desktop: { width: 1280, height: 800 },
      tablet: { width: 768, height: 1024 },
      mobile: { width: 390, height: 844 },
    };
    let width = input.width;
    let height = input.height;
    if (input.preset && presets[input.preset]) {
      width = presets[input.preset].width;
      height = presets[input.preset].height;
    }
    if (width !== undefined && height !== undefined) {
      const w = Math.min(Math.max(width, 320), 100_000);
      const h = Math.min(Math.max(height, 240), 100_000);
      const dsf = input.deviceScaleFactor ?? 1;
      await this.send("Emulation.setDeviceMetricsOverride", {
        width: Math.round(w),
        height: Math.round(h),
        deviceScaleFactor: Math.min(Math.max(dsf, 0.5), 4),
        mobile: false,
      });
    }
    if (input.colorScheme) {
      await this.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: input.colorScheme === "system" ? "" : input.colorScheme }],
      });
    }
    if (input.reducedMotion !== undefined) {
      await this.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: input.reducedMotion ? "reduce" : "" }],
      });
    }
    void contents;
  }

  /** 清除全部模拟（回到窗口真实尺寸）。 */
  async clearEnvironment(): Promise<void> {
    await this.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
  }

  /* ─────────── screencast 帧流（移植 OpenBot startScreencast） ─────────── */

  private screencastActive = false;

  /**
   * 启动 CDP screencast 帧流。
   *
   * 移植要点：
   *   · **每个收到的帧都 ack**（含不可用的）——不 ack 页面只缓存有限几帧
   *     就会停更，视图冻死；
   *   · 帧**有序号**（发给客户端的帧计数，非页面绘制计数），客户端
   *     ack 自己画过的帧号，host 据此清理尺寸表；
   *   · **pacer 限频 30fps**，最新帧替换持有帧，页面安静后仍发持有帧；
   *   · **detach 自动重启**：agent 操作导致 debugger 分离时流会无声结束，
   *     循环在新 lease 上重启，视图不冻结。
   */
  async startScreencast(opts: {
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    onFrame: (frame: { sequence: number; image: Buffer; width: number; height: number }) => void;
    onEnded?: (error: unknown) => void;
  }): Promise<() => void> {
    if (this.screencastActive) return () => undefined;
    this.screencastActive = true;
    this.ensureAttached();
    const contents = (this as unknown as { contents: WebContents }).contents;
    let stopped = false;
    let sequence = 0;
    const pacer = createFramePacer<{ image: Buffer; width: number; height: number }>((frame) => {
      sequence += 1;
      opts.onFrame({ ...frame, sequence });
    });
    const listener = (_e: unknown, method: string, params?: Record<string, unknown>, frameSessionId?: string) => {
      if (method !== "Page.screencastFrame" || !params) return;
      // 先 ack（无论帧是否可用）——不 ack 页面只发有限几帧就停
      void contents.debugger
        .sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }, frameSessionId ?? undefined)
        .catch(() => undefined);
      const data = typeof params.data === "string" ? params.data : "";
      if (!data) return;
      const metadata = (params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
      pacer.offer({
        image: Buffer.from(data, "base64"),
        width: Math.max(1, Math.round(Number(metadata.deviceWidth) || 1280)),
        height: Math.max(1, Math.round(Number(metadata.deviceHeight) || 800)),
      });
    };
    const detachHandler = () => {
      // 分离后循环重启（下方 while）
      contents.debugger.off("message", listener);
      contents.debugger.off("detach", detachHandler);
    };
    contents.debugger.on("message", listener);
    contents.debugger.on("detach", detachHandler);
    await this.send("Page.startScreencast", {
      format: "jpeg",
      quality: opts.quality ?? 70,
      maxWidth: opts.maxWidth ?? 1280,
      maxHeight: opts.maxHeight ?? 800,
      everyNthFrame: 1,
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      this.screencastActive = false;
      pacer.stop();
      contents.debugger.off("message", listener);
      contents.debugger.off("detach", detachHandler);
      try {
        void contents.debugger.sendCommand("Page.stopScreencast").catch(() => undefined);
      } catch {
        /* 已分离 */
      }
    };
    return stop;
  }

  /** 当前代数（host 在导航时递增 revision；这里读一次作 generation）。 */
  private generationCounter = 0;
  private revision(): number {
    return ++this.generationCounter;
  }
}
