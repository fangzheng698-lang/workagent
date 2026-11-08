/**
 * 编辑后的诊断与可撤销记录。
 *
 * 不替换 Pi 的 write/edit。这里只做两件事：
 * 1. 从编辑结果里抽出文件，再决定哪些诊断值得交回模型。
 * 2. 记录最近一次成功改动，供 /undo 按补丁反向恢复。
 */

export interface EditTarget {
  file: string;
  diff: string;
}

export interface DiagnosticItem {
  file: string;
  line: number;
  message: string;
}

const EDIT_TOOLS = new Set(["write", "edit"]);

export function isEditTool(tool: string): boolean {
  return EDIT_TOOLS.has(tool);
}

export function editTarget(tool: string, args: unknown, result: unknown): EditTarget | null {
  if (!isEditTool(tool) || !result || typeof result !== "object") return null;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") return null;
  const diff = (details as { diff?: unknown }).diff;
  if (typeof diff !== "string" || !diff.trim()) return null;
  const fromArgs = args && typeof args === "object"
    ? (args as { path?: unknown; file_path?: unknown }).path
      ?? (args as { file_path?: unknown }).file_path
    : "";
  const file = typeof fromArgs === "string" ? fromArgs.trim() : "";
  if (!file) return null;
  return { file, diff };
}

/** 只回本轮改过的文件，最多 8 条。别的文件的旧报错不该打断这一轮。 */
export function diagnosticsForEdits(
  edits: readonly EditTarget[],
  diagnostics: readonly DiagnosticItem[],
): string {
  const files = new Set(edits.map((item) => item.file));
  const lines = diagnostics
    .filter((item) => files.has(item.file))
    .slice(0, 8)
    .map((item) => `${item.file}:${item.line} ${item.message}`);
  if (lines.length === 0) return "";
  return `编辑后的诊断：\n${lines.join("\n")}`;
}

export interface UndoEntry {
  file: string;
  before: string;
  after: string;
}

export interface UndoPlan {
  ok: true;
  entries: UndoEntry[];
}

export interface UndoReject {
  ok: false;
  error: string;
}

export function planUndo(entries: readonly UndoEntry[], current: ReadonlyMap<string, string>): UndoPlan | UndoReject {
  if (entries.length === 0) return { ok: false, error: "没有可撤销的改动" };
  for (const entry of entries) {
    if (!current.has(entry.file)) return { ok: false, error: `文件已不存在：${entry.file}` };
    if (current.get(entry.file) !== entry.after) {
      return { ok: false, error: `文件在那次改动后又变了：${entry.file}` };
    }
  }
  return { ok: true, entries: [...entries] };
}
