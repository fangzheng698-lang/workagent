/**
 * 多层记忆萃取管线的**纯逻辑**（无 IO、无依赖），便于单测直接覆盖。
 *
 * ## 四层
 *
 *   working  —— 本轮进行中的上下文，不落盘
 *   semantic —— 项目长期事实   → MEMORY.md
 *   user     —— 用户稳定画像   → USER.md
 *   episodic —— 每轮流水日记   → diary/（只读回看，不注入）
 *
 * 为什么单独拆出来：萃取的难点全在"解析模型返回 + 合并增量"，
 * 这两步写错不会报错、只会静默丢记忆。放这里可以被 node --test 直接打。
 */

export type MemoryLayer = "working" | "semantic" | "user" | "episodic";
export type MemoryOpName = "ADD" | "UPDATE" | "DELETE";

export interface MemoryOp {
  op: MemoryOpName;
  layer: MemoryLayer;
  text: string;
  target?: string;
}

export interface ApplyResult {
  text: string;
  applied: MemoryOp[];
  skipped: Array<MemoryOp & { reason?: string }>;
}

const LAYERS: MemoryLayer[] = ["working", "semantic", "user", "episodic"];

/** 只有这两层会被落盘；working/episodic 由运行时自己管，不进 diff。 */
export const PERSISTED_LAYERS: ReadonlySet<MemoryLayer> = new Set<MemoryLayer>(["semantic", "user"]);

export const MAX_MEMORY_BYTES = 16 * 1024;
const MAX_OPS = 24;

const OP_RE = /^\s*(ADD|UPDATE|DELETE)\s+(semantic|user|working|episodic)\s*:\s*(.*)$/i;

/** 构造萃取提示词。要求模型只回结构化 diff，不回散文。 */
export function buildExtractPrompt(opts: {
  transcript: string;
  semantic?: string;
  user?: string;
  maxChars?: number;
}): string {
  const maxChars = opts.maxChars ?? 12000;
  const t = String(opts.transcript ?? "").slice(-maxChars);
  return [
    "你是长期运行的编码智能体的记忆管理员。",
    "从下面的对话里抽取**长期有效**的事实，输出结构化 diff。",
    "",
    "规则：",
    "- 只保留未来会话仍然成立的事实，不要记流水账。",
    "- semantic = 项目事实（架构、约定、路径、关键决策）。",
    "- user = 关于人的稳定偏好（角色、语气、工具口味、硬性要求）。",
    "- 不要输出 working / episodic，这两层不会被保存。",
    "- 不要重复 CURRENT MEMORY 里已有的事实。",
    "- 只输出 diff，一行一个操作，不要散文、不要代码围栏：",
    "  ADD semantic: <事实>",
    "  UPDATE user: <序号>=<新事实>",
    "  DELETE semantic: <序号>",
    "- <序号> 是该记忆块里条目的 0 基行号。",
    "- 如果没有值得沉淀的内容，只输出一行：NONE",
    "",
    "=== CURRENT MEMORY (semantic) ===",
    opts.semantic || "(empty)",
    "",
    "=== CURRENT USER PROFILE (user) ===",
    opts.user || "(empty)",
    "",
    "=== TRANSCRIPT ===",
    t,
  ].join("\n");
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function tryJsonArray(text: string): unknown[] | null {
  const direct = safeParse(text);
  if (Array.isArray(direct)) return direct;
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start >= 0 && end > start) {
    const sliced = safeParse(text.slice(start, end + 1));
    if (Array.isArray(sliced)) return sliced;
  }
  return null;
}

function normalizeOp(raw: unknown): MemoryOp | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const op = String(r.op ?? r.operation ?? "").toUpperCase();
  if (op !== "ADD" && op !== "UPDATE" && op !== "DELETE") return null;
  const layer = String(r.layer ?? "semantic").toLowerCase();
  if (!LAYERS.includes(layer as MemoryLayer)) return null;
  const text = String(r.text ?? r.fact ?? r.content ?? "").trim();
  if (op !== "DELETE" && !text) return null;
  const target = r.target != null ? String(r.target) : undefined;
  return { op: op as MemoryOpName, layer: layer as MemoryLayer, text, target };
}

/**
 * 解析模型返回的 diff。
 * 接受 JSON 数组 / JSONL / `OP layer: payload` 行。
 * 永远不抛错 —— 解析不出来就返回空数组（fail-open）。
 */
export function parseMemoryDiff(raw: unknown): MemoryOp[] {
  const out: MemoryOp[] = [];
  const text = String(raw ?? "").trim();
  if (!text || /^NONE\b/i.test(text)) return out;

  const arr = tryJsonArray(text);
  if (arr) {
    for (const item of arr) {
      const op = normalizeOp(item);
      if (op) out.push(op);
      if (out.length >= MAX_OPS) break;
    }
    return out;
  }

  for (const line of text.split(/\r?\n/)) {
    const m = OP_RE.exec(line);
    if (!m) continue;
    const op = m[1].toUpperCase() as MemoryOpName;
    const layer = m[2].toLowerCase() as MemoryLayer;
    let rest = String(m[3] ?? "").trim();
    let target: string | undefined;
    if (op !== "ADD") {
      const eq = rest.indexOf("=");
      if (eq >= 0) {
        target = rest.slice(0, eq).trim();
        rest = rest.slice(eq + 1).trim();
      } else {
        target = rest;
        rest = "";
      }
    }
    const norm = normalizeOp({ op, layer, text: rest, target });
    if (norm) out.push(norm);
    if (out.length >= MAX_OPS) break;
  }
  return out;
}

/** 把 markdown 记忆文档拆成条目与非条目行（标题等）。 */
export function splitBullets(text: string): { bullets: string[]; rest: string[] } {
  const lines = String(text ?? "").split(/\r?\n/);
  const bullets: string[] = [];
  const rest: string[] = [];
  for (const line of lines) {
    const m = /^\s*-\s+(.*)$/.exec(line);
    if (m) bullets.push(m[1].trim());
    else rest.push(line);
  }
  return { bullets, rest };
}

function headerOf(text: string): string | null {
  const { rest } = splitBullets(text);
  const first = rest.find((l) => /^#{1,6}\s+\S/.test(l));
  return first ? first.trim() : null;
}

export function renderMemory(bullets: string[], header?: string | null): string {
  const parts: string[] = [];
  if (header) parts.push(header, "");
  for (const b of bullets) parts.push(`- ${b}`);
  return parts.join("\n").replace(/\n+$/, "") + "\n";
}

function resolveIndex(target: string | undefined, bullets: string[]): number | null {
  if (target == null) return null;
  const s = String(target).trim();
  if (/^\d+$/.test(s)) {
    const i = Number(s);
    return i >= 0 && i < bullets.length ? i : null;
  }
  const idx = bullets.findIndex((b) => b.toLowerCase().includes(s.toLowerCase()));
  return idx >= 0 ? idx : null;
}

/**
 * 把某一层的 diff 应用到记忆文档。
 * 返回新文本 + applied/skipped，便于 UI 展示"这次到底改了什么"。
 */
export function applyMemoryOps(
  currentText: string,
  ops: MemoryOp[],
  layer: MemoryLayer,
): ApplyResult {
  const start = String(currentText ?? "");
  const { bullets } = splitBullets(start);
  const header = headerOf(start);
  const applied: MemoryOp[] = [];
  const skipped: Array<MemoryOp & { reason?: string }> = [];
  let size = Buffer.byteLength(start, "utf8");

  for (const op of ops ?? []) {
    if (op.layer !== layer) continue;
    if (!PERSISTED_LAYERS.has(layer)) {
      skipped.push({ ...op, reason: "layer-not-persisted" });
      continue;
    }

    if (op.op === "ADD") {
      if (bullets.includes(op.text)) {
        skipped.push({ ...op, reason: "duplicate" });
        continue;
      }
      const add = Buffer.byteLength(`- ${op.text}\n`, "utf8");
      if (size + add > MAX_MEMORY_BYTES) {
        skipped.push({ ...op, reason: "size-cap" });
        continue;
      }
      bullets.push(op.text);
      size += add;
      applied.push(op);
      continue;
    }

    const idx = resolveIndex(op.target, bullets);
    if (idx == null) {
      skipped.push({ ...op, reason: "no-target" });
      continue;
    }
    if (op.op === "UPDATE") {
      const delta = Buffer.byteLength(op.text, "utf8") - Buffer.byteLength(bullets[idx], "utf8");
      if (size + delta > MAX_MEMORY_BYTES) {
        skipped.push({ ...op, reason: "size-cap" });
        continue;
      }
      bullets[idx] = op.text;
      size += delta;
      applied.push(op);
    } else {
      const removed = bullets.splice(idx, 1)[0] ?? "";
      size -= Buffer.byteLength(`- ${removed}\n`, "utf8");
      applied.push(op);
    }
  }

  return { text: renderMemory(bullets, header), applied, skipped };
}

/** 节流：每 everyNTurns 轮最多萃取一次。 */
export function shouldExtract(opts: {
  turn: number;
  lastExtractedTurn?: number;
  everyNTurns?: number;
}): boolean {
  const everyNTurns = opts.everyNTurns ?? 3;
  if (!Number.isFinite(opts.turn)) return false;
  if (opts.lastExtractedTurn == null || opts.lastExtractedTurn < 0) return opts.turn >= 1;
  return opts.turn - opts.lastExtractedTurn >= everyNTurns;
}

/** 注入顺序：用户画像在前、项目记忆在后。 */
export function composeMemoryContext(opts: {
  semantic?: string;
  user?: string;
  maxChars?: number;
}): string {
  const maxChars = opts.maxChars ?? 8000;
  const parts: string[] = [];
  const u = String(opts.user ?? "").trim();
  const s = String(opts.semantic ?? "").trim();
  if (u) parts.push(`## 用户画像\n${u}`);
  if (s) parts.push(`## 项目记忆\n${s}`);
  const joined = parts.join("\n\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}
