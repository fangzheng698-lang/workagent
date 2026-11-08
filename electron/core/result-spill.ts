/**
 * 工具结果 spill —— DSH spill-policy 的 Cortex 移植（借鉴点第二条）。
 *
 * ## 解决什么问题
 *
 * Pi 只有 **bash** 工具有"截断后全文落盘"（full_output_path）。
 * fetch（网页正文）、MCP 工具、插件工具返回的大结果**整段进上下文**：
 * 一个 200KB 的网页抓取就吃掉几万 token，而且每一轮都重复携带
 * （session-prune 是事后清理，救得了历史救不了当轮）。
 *
 * DSH 的方案：工具结果超过 `maxInlineTokens` → 全文落盘到会话私有区 →
 * 上下文里只留**头部预览 + 引用路径**。存储失败 → 保留原文（宁可贵，
 * 不可丢——结果丢失比上下文膨胀更危险，模型会以为工具没返回）。
 *
 * ## 为什么是纯函数 + 薄 IO
 *
 * 裁决错了有两类静默失败：阈值太低 → 处处 spill，模型读个 head 也要
 * 开文件，体验劣化；阈值太高 → 永不生效。裁决矩阵必须能脱离
 * Electron 单测；IO 只有两个函数（写盘/读回），看得见摸得着。
 *
 * ## 接线点
 *
 * pi-runtime 的 `tool_result` 扩展事件（SDK 官方改写点，CustomToolResult
 * 事件带 toolName）。bash 不走这里（已有 full_output_path，双重 spill
 * 只会混乱）；read/grep 等只读工具不走（结果本来就该短，且它们有自己
 * 的截断）。覆盖面：fetch、web_search、MCP、插件工具——一切大结果来源。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** 触发 spill 的 inline token 上限。与 DSH 的 maxInlineTokens 同义。 */
export const DEFAULT_MAX_INLINE_TOKENS = 8_000;

/** spill 文件的单文件上限（字节）。防一次异常结果写爆磁盘。 */
export const MAX_SPILL_FILE_BYTES = 8 * 1024 * 1024;

/** 上下文里保留的预览长度（字符）。头部 + 引用路径，够模型判断要不要取回。 */
export const SPILL_PREVIEW_CHARS = 1_200;

/** CJK 字符按 ~1.6 token 估、ASCII 按 ~4 字符 1 token 估的粗算。 */
export function estimateTokens(text: string): number {
  const s = String(text ?? "");
  if (!s) return 0;
  let cjk = 0;
  for (const ch of s) {
    if (ch.charCodeAt(0) > 0x2e7f) cjk += 1; // CJK 及全角区
  }
  const ascii = s.length - cjk;
  return Math.ceil(cjk * 1.6 + ascii / 4);
}

/** spill 的裁决输入。 */
export interface SpillDecisionInput {
  /** 工具名。bash 不参与（已有 full_output_path）。 */
  toolName: string;
  /** 工具结果的文本内容（content 的 text 拼接）。 */
  text: string;
  /** 阈值（token）。未传用 DEFAULT_MAX_INLINE_TOKENS。 */
  maxInlineTokens?: number;
}

export type SpillDecision =
  | { spill: false; reason: "below-threshold" | "excluded-tool" | "empty"; tokens: number }
  | { spill: true; tokens: number; maxInlineTokens: number };

/** 不参与 spill 的工具：bash 有自己的落盘；read/grep/ls/find 结果本该短。 */
const EXCLUDED_TOOLS = new Set(["bash", "powershell", "read", "grep", "find", "ls", "edit", "write"]);

/** 裁决：这条工具结果要不要 spill。 */
export function shouldSpill(input: SpillDecisionInput): SpillDecision {
  const text = String(input.text ?? "");
  const tokens = estimateTokens(text);
  if (!text.trim()) return { spill: false, reason: "empty", tokens };
  if (EXCLUDED_TOOLS.has(input.toolName)) return { spill: false, reason: "excluded-tool", tokens };
  const max = input.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS;
  if (tokens <= max) return { spill: false, reason: "below-threshold", tokens };
  return { spill: true, tokens, maxInlineTokens: max };
}

/** spill 产物的元信息（上下文里的引用块就靠它渲染）。 */
export interface SpillRef {
  /** 落盘绝对路径。 */
  filePath: string;
  /** 原始字符数（供模型估算值不值得取回）。 */
  totalChars: number;
  /** 估算 token 数。 */
  totalTokens: number;
  /** 工具名 + 调用参数摘要（引用块第一行用）。 */
  origin: string;
}

/**
 * 上下文里的引用块：头部预览 + 取回指引。
 *
 * 模型看到它就知道：完整内容在 filePath，用 read 工具（可带 offset/limit）
 * 按需取回。预览截断处标注省略，避免模型把半截当全文。
 */
export function renderSpillRef(ref: SpillRef, fullText: string): string {
  const preview = fullText.slice(0, SPILL_PREVIEW_CHARS);
  const ellipsis = fullText.length > SPILL_PREVIEW_CHARS ? "\n[...已截断，完整内容见下方路径...]" : "";
  return (
    `[结果已溢出落盘（spill）：${ref.origin}\n` +
    `完整结果 ${ref.totalChars} 字符（约 ${ref.totalTokens} tokens）已保存到：${ref.filePath}\n` +
    `需要时用 read 工具按需读取该文件（可分段）。\n` +
    `── 前 ${SPILL_PREVIEW_CHARS} 字符预览 ──\n` +
    `${preview}${ellipsis}`
  );
}

/**
 * 执行 spill：全文落盘 → 返回引用块文本。
 *
 * 写盘失败**不抛错**：返回 null，调用方保留原文进上下文（宁可贵不可丢）。
 * 超过 MAX_SPILL_FILE_BYTES 的部分截断（极端异常的防炸盘）。
 */
export function spillToSession(
  sessionDir: string,
  toolCallId: string,
  toolName: string,
  argsSummary: string,
  fullText: string,
): { refText: string; ref: SpillRef } | null {
  const text = String(fullText ?? "");
  if (!text.trim()) return null;
  try {
    const spillDir = path.join(sessionDir, ".cerebro", "spills");
    fs.mkdirSync(spillDir, { recursive: true });
    const safeId = String(toolCallId || `call-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
    const filePath = path.join(spillDir, `${safeId}-${toolName.replace(/[^a-z0-9_-]/gi, "_")}.txt`);
    const bounded = text.length > MAX_SPILL_FILE_BYTES ? text.slice(0, MAX_SPILL_FILE_BYTES) : text;
    fs.writeFileSync(filePath, bounded, "utf-8");
    const ref: SpillRef = {
      filePath,
      totalChars: text.length,
      totalTokens: estimateTokens(text),
      origin: `${toolName} ${String(argsSummary ?? "").slice(0, 80)}`.trim(),
    };
    return { refText: renderSpillRef(ref, bounded), ref };
  } catch {
    return null; // 存储失败：调用方保留原文（宁可贵，不可丢）
  }
}

/** 读回一份 spill 文件（模型用 read 工具即可，这里给 UI 预览用）。 */
export function readSpillFile(filePath: string): string | null {
  if (!filePath.includes(`${path.sep}.cerebro${path.sep}spills${path.sep}`)) return null;
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}
