/**
 * fill_fields 事务 —— 多字段原子填充（移植 OpenBot browser-fill-fields.ts
 * 与 browser-cdp.ts fillFields 的设计，Effect 换 async/await）。
 *
 * ## 事务语义（OpenBot 实测沉淀）
 *
 *   · 一次填 1..16 个 main-frame 原生 text input/textarea；
 *   · **preflight 先于一切输入**：所有字段全部通过校验才开始填——
 *     不存在"填了 3 个发现第 4 个坏了"的中间态；
 *   · 每字段身份指纹（localName/type/autocomplete/id/name/aria-label/
 *     placeholder/maxlength/pattern）+ 原始 value 两层校验，填充前后
 *     各验一次，页面任何变化 → target_changed 停止；
 *   · refuse 清单：password/one-time-code/cc-* autocomplete（凭据与
 *     支付卡走 secret 双通道）、contenteditable、frames、hidden/
 *     disabled/readonly、不可见；
 *   · 结果只含下标：confirmed[] / failedIndex / uncertainIndex——
 *     **绝不保留字段文本或页面异常**；
 *   · 空字段清空语义：无输入，但 preflight 非空时补 Backspace
 *     （空字段也要跑页面的 key handler）。
 */

export const FILL_FIELDS_LIMITS = {
  maxFields: 16,
  maxTextBytes: 16 * 1024,
  maxTimeoutMs: 30_000,
} as const;

export type FillFieldsReason =
  | "invalid_target"
  | "stale_snapshot"
  | "target_changed"
  | "document_changed"
  | "deadline";

export interface FillFieldsProgress {
  confirmed: number[];
  failedIndex: number | null;
  uncertainIndex: number | null;
  stopped: boolean;
}

/** 固定页内代码：只对保留的元素句柄执行，无调用方提供 JS（OpenBot FILL_FIELD_STATE_FUNCTION 移植）。 */
export const FILL_FIELD_STATE_FUNCTION = String.raw`function(expected, origin, select, text, requireActive) {
  if (!this.isConnected || this.ownerDocument !== document || window !== window.top || location.origin !== origin) return null;
  if (this.localName !== 'textarea' && (this.localName !== 'input' || !['text', 'search', 'tel', 'url', 'email'].includes(this.type))) return null;
  if (this.isContentEditable || this.readOnly || this.disabled || this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true') return null;
  const autocomplete = (this.getAttribute('autocomplete') || this.form?.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
  if (autocomplete.some(value => value.includes('password') || value === 'one-time-code' || value.startsWith('cc-'))) return null;
  if (this.getClientRects().length === 0) return null;
  for (let element = this; element; element = element.parentElement || element.getRootNode()?.host) {
    const style = getComputedStyle(element);
    if (element.hidden || element.inert || element.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.contentVisibility === 'hidden' || style.opacity === '0') return null;
  }
  const fingerprint = JSON.stringify([this.localName, this.type || '', this.getAttribute('autocomplete'), this.form?.getAttribute('autocomplete'), this.getAttribute('id'), this.getAttribute('name'), this.getAttribute('aria-label'), this.getAttribute('placeholder'), this.getAttribute('maxlength'), this.getAttribute('pattern')]);
  const state = JSON.stringify([fingerprint, this.value]);
  if (expected !== null && (text === null ? state !== expected : fingerprint !== JSON.parse(expected)[0])) return null;
  if (select || requireActive) {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active !== this) return null;
    if (select) this.select();
  }
  if (text !== null && this.value !== text) return null;
  return state;
}`;

/** 事务执行器：按序处理 prepared 字段，进度只留下标（OpenBot fillPreparedFields 移植）。 */
export async function fillPreparedFields(
  prepared: ReadonlyArray<{
    verify: () => Promise<void>;
    replace: (onDispatch: () => void) => Promise<void>;
  }>,
  progress: FillFieldsProgress,
  deadline: number,
  checkPolicy: () => void,
): Promise<void> {
  for (const [index, field] of prepared.entries()) {
    progress.failedIndex = index;
    if (progress.stopped || Date.now() >= deadline) throw new Error("deadline");
    checkPolicy();
    await field.verify();
    await field.replace(() => {
      progress.uncertainIndex = index;
    });
    progress.confirmed.push(index);
    progress.uncertainIndex = null;
  }
  progress.failedIndex = null;
}
