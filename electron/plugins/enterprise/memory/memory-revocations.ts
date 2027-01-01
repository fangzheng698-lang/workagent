/**
 * 撤回登记（user-revoked）—— 用户收回的内容，模型不得再写回。
 *
 * ## 它堵的是什么洞
 *
 * 记忆的去重只看"文件里有没有这条"（applyMemoryOps 的
 * duplicate / redundant 两道检查）。用户删掉一条事实后，文件里
 * 确实没有了，但萃取模型下一轮可能把同一件事**换个说法**再 ADD
 * 进来 —— 严格去重拦不住变体，于是用户看到"我明明删了，它又回来了"。
 *
 * AGH RSI 的对应机制叫 taking it back：撤回优先于一切自动保存，
 * 同内容（含空白/大小写差异）此后一律拒绝（user-revoked）。
 *
 * ## 登记来源（v1 只认两个确定性入口）
 *
 * 1. **UI 删除**（memoryDelete）—— 用户点了删除按钮，意图最明确；
 * 2. **手动保存差分**（saveMemory / saveUserProfile）—— 保存前后
 *    逐条对比：被移除的条目视为撤回，重新出现的条目视为用户自己
 *    收回了撤回（clear）。
 *
 * 模型 DELETE **不**登记：那不是用户撤回，是萃取的自我修正。
 * 直接手改文件（不经 UI）v1 不检测 —— 没有可信的"删除时刻"信号，
 * 硬猜会把跨会话的系统写入误判成撤回。已知限制，文档如实标注。
 *
 * ## 撤回的解除
 *
 * 用户亲手把同一条加回来（手动保存差分里重新出现）→ 清除登记。
 * 用户的最新意志永远赢过历史登记，与 AGH 的 own-save-clears 同语义。
 *
 * ## 存储
 *
 * `<memory>/.revocations.json`，与 .meta.json 同级同风格：
 *   { "version": 1, "revoked": { "<指纹>": { "text", "at", "source" } } }
 * 指纹与新鲜度索引用同一个 factFingerprint（归一化后哈希），
 * 标点/空白差异不算新内容。损坏/丢失按空索引处理（fail-open）：
 * 登记只是增益，绝不能反过来弄坏记忆本身。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { factFingerprint } from "./memory-freshness.js";
import { normalizeFact } from "./memory-domains.js";

/** 一条撤回登记。text 留原文，供变体包含判定与人工排查。 */
export interface RevocationEntry {
  text: string;
  /** 撤回时间（ISO）。超限时按它淘汰最旧的。 */
  at: string;
  /** 登记来源：UI 删除 / 手动保存差分。 */
  source: "ui-delete" | "manual-save";
}

export interface RevocationsFile {
  version: 1;
  revoked: Record<string, RevocationEntry>;
}

/** 索引文件名（与 .meta.json 同级，前导点避免被当事实文件扫描）。 */
export const REVOCATIONS_FILENAME = ".revocations.json";

/**
 * 登记上限。撤回名单是黑名单不是档案：超过上限按 `at` 淘汰最旧的，
 * 保证"最近撤回的内容"永远被记住，而不让三年前的撤回挤占空间。
 */
export const MAX_REVOCATIONS = 200;

/**
 * 变体包含判定的最小归一化长度（两侧都要求）。
 * 归一化后低于它的文本不做包含匹配 —— "用 pnpm" 这类短句
 * 几乎是任何条目的子串，放开匹配会大面积误伤。
 */
export const MIN_VARIANT_CHARS = 12;

/**
 * 否定翻转保护。
 *
 * 归一化只剥空白标点、保留词序，于是英文 `do not use X` 归一化后
 * 变成 `donotuseX` —— 它**包含** `useX`，会被当成"拉长变体"拦下。
 * 但那恰恰是用户撤回「用 X」后写下的相反意志（「不要用 X」），
 * 必须放行。中文否定因语序不同天然不会包含，中英混排同样会中招。
 *
 * 判定只看**匹配段之前**的否定词：
 * - `do not use X` / `不要 use X` → 否定修饰整个断言 → 放行；
 * - `use X，不要只改源码` → 否定在匹配段之后（附加从句）→ 仍按变体拦截。
 *
 * 英文词用 \b 边界，避免 `note`/`normal` 里的 no/not 误触发。
 */
const NEGATION_RE =
  /(?:\bnot\b|\bnever\b|\bno\b|\bdon'?t\b|\bdoesn'?t\b|\bdidn'?t\b|\bcan(?:not|'t)\b|\bwont\b|\bwithout\b|\bavoid\b|\bprohibit\b|不要|不用|不准|不可|不能|不该|勿|禁止|禁用|停用|取消|避免|不是|无需|不再)/giu;

function hasNegation(text: string): boolean {
  NEGATION_RE.lastIndex = 0;
  return NEGATION_RE.test(String(text ?? ""));
}

function hasNegationBefore(text: string, endIndex: number): boolean {
  NEGATION_RE.lastIndex = 0;
  return NEGATION_RE.test(String(text ?? "").slice(0, Math.max(0, endIndex)));
}

/**
 * 与 normalizeFact 同规则，但保留「归一化字符 → 原文 UTF-16 下标」映射，
 * 用于定位匹配段之前的否定词。按码点遍历（与 /gu 正则一致），
 * 避免 emoji 这类代理对在逐单元判断时被当成两个普通字符留下。
 */
function normalizeWithMap(text: string): { norm: string; map: number[] } {
  const lower = String(text ?? "").toLowerCase();
  let norm = "";
  const map: number[] = [];
  let offset = 0;
  for (const ch of lower) {
    if (!/[\s\p{P}\p{S}]/u.test(ch)) {
      norm += ch;
      map.push(offset);
    }
    offset += ch.length;
  }
  return { norm, map };
}

/** 空索引。 */
export function emptyRevocations(): RevocationsFile {
  return { version: 1, revoked: {} };
}

/** 读索引。文件不存在/损坏 → 空索引（fail-open：登记丢了不能坏记忆）。 */
export function loadRevocations(dir: string): RevocationsFile {
  try {
    const raw = fs.readFileSync(path.join(dir, REVOCATIONS_FILENAME), "utf8");
    const parsed = JSON.parse(raw) as RevocationsFile;
    if (parsed?.version !== 1 || typeof parsed.revoked !== "object" || !parsed.revoked) {
      return emptyRevocations();
    }
    return parsed;
  } catch {
    return emptyRevocations();
  }
}

/** 写索引。写失败向上抛（调用方决定要不要吞）——静默丢登记比报错更隐蔽。 */
export function saveRevocations(dir: string, file: RevocationsFile): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, REVOCATIONS_FILENAME), `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

/** 按撤回时间淘汰最旧的，保证 revoked 不超过 MAX_REVOCATIONS。 */
function capRevocations(file: RevocationsFile): void {
  const entries = Object.entries(file.revoked);
  if (entries.length <= MAX_REVOCATIONS) return;
  entries.sort((a, b) => String(a[1]?.at ?? "").localeCompare(String(b[1]?.at ?? "")));
  file.revoked = Object.fromEntries(entries.slice(entries.length - MAX_REVOCATIONS));
}

/** 登记（fp 已存在时只刷新 at/source，text 保留首次原文）。 */
export function registerRevocation(
  dir: string,
  text: string,
  source: RevocationEntry["source"],
): { ok: true; fingerprint: string } | { ok: false; reason: "empty" } {
  const body = String(text ?? "").trim();
  const fp = factFingerprint(body);
  if (!fp) return { ok: false, reason: "empty" };
  const file = loadRevocations(dir);
  const prev = file.revoked[fp];
  file.revoked[fp] = {
    text: prev?.text ?? body,
    at: new Date().toISOString(),
    source,
  };
  capRevocations(file);
  saveRevocations(dir, file);
  return { ok: true, fingerprint: fp };
}

/** 解除登记（用户亲手加回）。不存在时返回 cleared=false，不算错误。 */
export function clearRevocation(
  dir: string,
  text: string,
): { ok: true; cleared: boolean } {
  const fp = factFingerprint(String(text ?? "").trim());
  if (!fp) return { ok: true, cleared: false };
  const file = loadRevocations(dir);
  if (!file.revoked[fp]) return { ok: true, cleared: false };
  delete file.revoked[fp];
  saveRevocations(dir, file);
  return { ok: true, cleared: true };
}

export type RevocationMatch = { fingerprint: string; kind: "exact" | "variant" };

/**
 * 一条待写入的记忆是否命中撤回登记。
 *
 * 两级匹配：
 * 1. **exact** —— 归一化指纹相同（标点/空白/大小写差异不算新内容）；
 * 2. **variant** —— 归一化文本互为包含（模型换个说法重写同一条事实，
 *    核心断言几乎必然保留：要么被旧文本覆盖，要么覆盖旧文本）。
 *    两侧归一化长度都必须 ≥ MIN_VARIANT_CHARS，短句不参与，
 *    防止"用 pnpm"匹配一切。
 *
 * @returns null = 未命中，可以写。
 */
export function matchRevocation(
  text: unknown,
  revoked: Record<string, RevocationEntry>,
): RevocationMatch | null {
  const body = String(text ?? "").trim();
  if (!body) return null;
  const fp = factFingerprint(body);
  if (fp && revoked[fp]) return { fingerprint: fp, kind: "exact" };
  const cand = normalizeWithMap(body);
  const norm = cand.norm;
  if (norm.length < MIN_VARIANT_CHARS) return null;
  for (const [key, entry] of Object.entries(revoked)) {
    const oldText = String(entry?.text ?? "");
    const old = normalizeWithMap(oldText);
    if (old.norm.length < MIN_VARIANT_CHARS) continue;

    // 撤回包含候选（模型缩短说法）：否定若出现在撤回句的匹配段之前，
    // 说明候选把「不要 X」翻转成了「X」——新意志，放行。
    if (old.norm.includes(norm)) {
      const startInOld = old.map[old.norm.indexOf(norm)];
      if (hasNegationBefore(oldText, startInOld) && !hasNegation(body)) continue;
      return { fingerprint: key, kind: "variant" };
    }

    // 候选包含撤回（模型拉长说法）：同理，否定若在匹配段之前，
    // 是「不要用 X」这类相反断言，不是同一条事实的变体。
    if (norm.includes(old.norm)) {
      const startInNew = cand.map[norm.indexOf(old.norm)];
      // 不检查 oldText 自身是否含否定词：撤回句自带的「不要…」是原断言的
      // 一部分（如「要求贴原文，不要改写」），候选在它前面再加「不要」
      // 才是真正的翻转。作用域只看候选匹配段之前。
      if (hasNegationBefore(body, startInNew)) continue;
      return { fingerprint: key, kind: "variant" };
    }
  }
  return null;
}

/** 手动保存差分的纯逻辑：保存前有、保存后没有的条目 = 被移除。 */
export function manualSaveDiff(
  beforeTexts: string[],
  afterTexts: string[],
): { removed: string[] } {
  const before = new Map<string, string>();
  for (const b of beforeTexts ?? []) {
    const fp = factFingerprint(String(b ?? "").trim());
    if (fp) before.set(fp, String(b).trim());
  }
  const after = new Set<string>();
  for (const b of afterTexts ?? []) {
    const fp = factFingerprint(String(b ?? "").trim());
    if (fp) after.add(fp);
  }
  const removed: string[] = [];
  for (const [, text] of before) {
    // 注意：Map 按 fp 去重，同指纹多条只留一条 —— 差分关心的是"内容"不是行
    if (!after.has(factFingerprint(text))) removed.push(text);
  }
  return { removed };
}

/**
 * 手动保存差分落盘。
 *
 * - removed → 登记（source=manual-save）：用户保存时删掉的内容 = 收回；
 * - **命中现存登记的保存内容 → 解除**：判断"用户亲手加回"的唯一可信
 *   依据不是"这条在上次保存里有没有"（未变更条目永远都在，会误清；
 *   而真正加回的撤回条目恰恰不在），而是"它是否正躺在撤回名单里"。
 *   AGH 的 own-save-clears 是同语义。
 *
 * 单条失败不中断（逐条 try，索引是增益不是闸门）。
 */
export function applyManualSaveDiff(
  dir: string,
  beforeTexts: string[],
  afterTexts: string[],
): { revoked: number; cleared: number } {
  const { removed } = manualSaveDiff(beforeTexts, afterTexts);
  let revokedCount = 0;
  let clearedCount = 0;
  for (const text of removed) {
    try {
      const r = registerRevocation(dir, text, "manual-save");
      if (r.ok) revokedCount += 1;
    } catch { /* 单条登记失败不中断 */ }
  }
  try {
    const file = loadRevocations(dir);
    for (const b of afterTexts ?? []) {
      const fp = factFingerprint(String(b ?? "").trim());
      if (fp && file.revoked[fp]) {
        delete file.revoked[fp];
        clearedCount += 1;
      }
    }
    if (clearedCount > 0) saveRevocations(dir, file);
  } catch { /* 解除失败不中断 */ }
  return { revoked: revokedCount, cleared: clearedCount };
}
