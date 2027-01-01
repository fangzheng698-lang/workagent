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

import { matchRevocation, type RevocationsFile } from "./plugins/enterprise/memory/memory-revocations.js";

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
  /**
   * 写满拒绝。
   *
   * 与 skipped 的区别：skipped 是“这条不该写”（重复、无目标）。
   * rejected 是“这条该写，但仓库满了，系统拒绝猜测该删谁”。
   * 调用方必须把 retryHint 交回模型，不能当成成功。
   */
  rejected: Array<MemoryOp & { reason: "size-cap"; bytesNeeded: number }>;
  /** 非空 = 本轮有写入被拒绝。空串 = 没有容量问题。 */
  retryHint: string;
}

const LAYERS: MemoryLayer[] = ["working", "semantic", "user", "episodic"];

/** 只有这两层会被落盘；working/episodic 由运行时自己管，不进 diff。 */
export const PERSISTED_LAYERS: ReadonlySet<MemoryLayer> = new Set<MemoryLayer>(["semantic", "user"]);

export const MAX_MEMORY_BYTES = 16 * 1024;
const MAX_OPS = 24;

const OP_RE = /^\s*(ADD|UPDATE|DELETE)\s+(semantic|user|working|episodic)\s*:\s*(.*)$/i;

/**
 * 把记忆文档渲染成**带 [n] 序号**的形式，供萃取 prompt 引用。
 *
 * 为什么必须带序号：UPDATE / DELETE 靠 0 基序号定位条目，而让模型
 * 对着一份没有编号的 markdown 数行号，错一次就改错一条记忆 ——
 * 比不改更糟（静默污染）。编号后序号即所见。
 */
function renderNumbered(text: string): string {
  const raw = String(text ?? "");
  if (!raw.trim()) return "(empty)";
  const out: string[] = [];
  let i = 0;
  for (const line of raw.split(/\r?\n/)) {
    const m = /^(\s*)-\s+(.*)$/.exec(line);
    if (m) {
      out.push(`[${i++}] ${m[2].trim()}`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n").trimEnd();
}

/**
 * 构造萃取提示词。要求模型只回结构化 diff，不回散文。
 *
 * ## 设计目标：持续精进，而不是持续变长
 *
 * 旧版提示词只说了"不要重复已有事实"，结果模型仍然倾向于 ADD：
 * 每条新观察都落成新条目，MEMORY.md 单调递增，三个月后没人敢信它。
 * 这一版把"精进"写成可执行的规则：
 *
 *   1. **少即是多** —— ADD 之前必须先想能不能 UPDATE 合并进旧条目；
 *   2. **演化优先** —— 旧记忆被证伪/细化/过时时，UPDATE / DELETE 是
 *      **义务**不是选项：记忆的增长以淘汰旧条目为前提；
 *   3. **精确可执行** —— 文件类事实必须写完整文件名（含扩展名），
 *     杜绝"某个文档"式近似重名（曾因近似重名把 A 文件的结论
 *      安到 B 文件头上）。
 *
 * 输出格式与旧版完全一致（OP layer: payload），parseMemoryDiff 不用改。
 */
export function buildExtractPrompt(opts: {
  transcript: string;
  semantic?: string;
  user?: string;
  maxChars?: number;
}): string {
  const maxChars = opts.maxChars ?? 12000;
  const t = String(opts.transcript ?? "").slice(-maxChars);
  const semanticText = opts.semantic ?? "";
  /**
   * 体积压力提示：记忆接近上限时，ADD 会被 applyMemoryOps 直接跳过
   * （skip reason = size-cap），而模型并不知道 —— 于是它继续 ADD，
   * 用户看到的是"萃取跑了但什么都没记住"。
   *
   * 与其到上限才失败，不如在 70% 处就明确要求做一次瘦身：
   * 合并同类、删掉过期条目，腾出空间。这是"持续精进"里
   * 「淘汰」那一半，只靠"不要重复"是做不到的。
   */
  const semanticBytes = Buffer.byteLength(semanticText, "utf8");
  const pressure =
    semanticBytes > MAX_MEMORY_BYTES * 0.7
      ? [
          "## ⚠ 体积压力（当前 " + semanticBytes + " / " + MAX_MEMORY_BYTES + " 字节，超过 70%）",
          "",
          "接近上限时新事实会被系统直接丢弃。本轮优先做瘦身：把同类条目合并成一条、删掉已失效或可从代码直接读到的事实，再考虑新增。",
          "",
        ]
      : [];
  return [
    "你是长期运行的编码智能体的记忆管理员。",
    "唯一目标：让 MEMORY.md / USER.md **持续精进** —— 每次萃取后记忆变得更准、更紧、更好用，而不是变长。",
    "",
    "## 三条铁律",
    "",
    "1. **少即是多。** 记忆是索引不是账本。能合并进旧条目的，绝不新增；每条 ADD 之前先问自己：能不能用 UPDATE 更新一条已有的？",
    "2. **持续精进。** 本轮对话若证明某条旧记忆已过时、被细化或被证伪，必须用 UPDATE 修正或 DELETE 删除 —— 记忆的增长以淘汰旧条目为前提。",
    "3. **精确可执行。** 每条事实必须具体到能直接行动：文件类事实写完整文件名（含扩展名），路径写绝对路径，版本/日期/命令写确切值。禁止\"大概、可能、某个文件、好像是\"这类模糊词。",
    "",
    "**每条控制在 60 字以内。** 记忆是索引：写\"结论 + 关键参数\"，不写论证过程；写不下的细节属于代码/文档，不属于记忆。输出越长越容易被截断，半句事实比不记更糟。",
    "",
    "## 什么值得记",
    "",
    "- semantic：项目长期事实 —— 架构决策与理由、关键文件/目录的精确路径、构建部署命令、环境约定、踩过的坑与根因。",
    "- user：**只记稳定偏好与硬性要求** —— 沟通语言、格式要求（如结论先行）、工作习惯、明确说过的\"必须/不要\"。身份、职业、公司、行业、客户关系等会随场景变化的标签一律不写 user。",
    "",
    "## 什么不值得记（出现一律忽略）",
    "",
    "- 本轮任务的临时状态（\"正在做 X\"）—— 做完即失效。",
    "- 代码里直接读得到的内容（函数签名、目录树、配置默认值）—— 需要时再读，不占记忆。",
    "- 通用工程常识与教程内容 —— 模型本来就会。",
    "- 寒暄、情绪表达、一次性结论。",
    "- **身份/职业/公司/行业标签**（如\"用户是 X 公司销售\"\"主攻 Y 行业\"）：会随工作变动失效，且每轮注入会把一次性场景固化成人设。确需留痕时写 semantic 并带日期和\"当时\"字样（如\"2026-11-17 曾以…身份讨论…\"），绝不写 user。",
    "",
    "## 冲突与合并",
    "",
    "- 新事实与旧记忆矛盾 → UPDATE 旧条目（不要 ADD 一条新的让两条并存互相打架）。",
    "- 新事实是旧记忆的细化 → UPDATE 旧条目，把细节并进去。",
    "- USER.md 里的身份类断言若被本轮证明只是场景或已过期 → 必须 DELETE user: <序号>，不要留着并存，也不要换一个新身份继续写进 user。",
    "- 同一主题的多条内容 → 合并成一条 ADD。",
    "- 与已有事实等价 → 不输出（系统本来就会去重）。",
    ...pressure,
    "",
    "## 输出格式（一行一个操作，不要散文、不要代码围栏）",
    "",
    "  ADD semantic: <事实>",
    "  UPDATE user: <序号>=<新事实>",
    "  DELETE semantic: <序号>",
    "  DELETE user: <序号>",
    "",
    "<序号> 是 CURRENT MEMORY 里每条前的 [n]（0 基）。",
    "没有值得沉淀的内容时，只输出一行：NONE",
    "",
    "=== CURRENT MEMORY (semantic，[n] 为条目 0 基序号) ===",
    renderNumbered(semanticText),
    "",
    "=== CURRENT USER PROFILE (user，[n] 为条目 0 基序号) ===",
    renderNumbered(opts.user ?? ""),
    "",
    "=== TRANSCRIPT（最近对话，早的在前） ===",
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
 * 语义包含判定 —— 拦截"新事实其实是旧事实的子集"。
 *
 * ## 为什么不只做字符串精确去重
 *
 * 精确去重只能挡住逐字相同的条目。真实冗余长这样：
 *
 *   [3] 构建命令为 cd web && npm run build
 *   [7] 构建命令为 npm run build        ← 新增，信息量更少，纯冗余
 *
 * 两条并存后，未来会话读到 7 会以为有两条独立证据，实际只是重复。
 * 判据只做**单向包含**：新条目被旧条目完整覆盖 → 没有带来新信息，丢。
 * 反向（旧的是新的子集）不拦 —— 那说明新条目更精确，该走 UPDATE
 * （由模型决定），系统层硬拦会丢掉真实更新。
 *
 * 比较前去掉空白与标点：中文事实的标点写法极不统一，带标点比会漏判。
 */
function normalizeForCompare(s: string): string {
  return String(s ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function isSubsumedBy(newText: string, bullets: string[]): boolean {
  const n = normalizeForCompare(newText);
  // 太短的串做包含判断误杀率高（"用 vite" / "用 vite 5"），不做
  if (n.length < 8) return false;
  return bullets.some((b) => normalizeForCompare(b).includes(n));
}

/**
 * 把某一层的 diff 应用到记忆文档。
 * 返回新文本 + applied/skipped，便于 UI 展示"这次到底改了什么"。
 */
export function applyMemoryOps(
  currentText: string,
  ops: MemoryOp[],
  layer: MemoryLayer,
  revoked?: RevocationsFile["revoked"],
): ApplyResult {
  const start = String(currentText ?? "");
  const { bullets } = splitBullets(start);
  const header = headerOf(start);
  const applied: MemoryOp[] = [];
  const skipped: Array<MemoryOp & { reason?: string }> = [];
  const rejected: Array<MemoryOp & { reason: "size-cap"; bytesNeeded: number }> = [];
  let size = Buffer.byteLength(start, "utf8");

  for (const op of ops ?? []) {
    if (op.layer !== layer) continue;
    if (!PERSISTED_LAYERS.has(layer)) {
      skipped.push({ ...op, reason: "layer-not-persisted" });
      continue;
    }

    if (op.op === "ADD") {
      /**
       * 撤回登记（user-revoked）：用户收回过的内容，模型不得写回。
       * exact（同指纹）与 variant（归一化互为包含的变体）两级匹配 ——
       * 这是堵"萃取换个说法把删掉的事实加回来"的那道闸。
       * 放在最前：登记过的内容连"判重"都不配进，更不该碰容量。
       */
      if (revoked) {
        const hit = matchRevocation(op.text, revoked);
        if (hit) {
          skipped.push({ ...op, reason: "user-revoked" });
          continue;
        }
      }
      if (bullets.includes(op.text)) {
        skipped.push({ ...op, reason: "duplicate" });
        continue;
      }
      /**
       * 近似去重：新条目被已有条目完整覆盖 = 没带来新信息。
       * 提示词里已经要求"能合并就不新增"，但模型不总是听话 ——
       * 系统层再拦一次，代价是一次字符串比较。
       */
      if (isSubsumedBy(op.text, bullets)) {
        skipped.push({ ...op, reason: "redundant" });
        continue;
      }
      const add = Buffer.byteLength(`- ${op.text}\n`, "utf8");
      if (size + add > MAX_MEMORY_BYTES) {
        /**
         * 写满即拒绝，不静默丢。
         *
         * 旧行为把 ADD 放进 skipped 后继续。模型看不到拒绝，
         * 下一轮还是 ADD，用户看到的是“萃取跑了但没记住”。
         * 这里不改已有条目：该删谁由模型决定，系统不猜。
         */
        rejected.push({ ...op, reason: "size-cap", bytesNeeded: size + add - MAX_MEMORY_BYTES });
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
      /** UPDATE 的新文本同样不得命中撤回登记 —— 换个说法覆盖旧条目也算写回。 */
      if (revoked) {
        const hit = matchRevocation(op.text, revoked);
        if (hit) {
          skipped.push({ ...op, reason: "user-revoked" });
          continue;
        }
      }
      const delta = Buffer.byteLength(op.text, "utf8") - Buffer.byteLength(bullets[idx], "utf8");
      if (size + delta > MAX_MEMORY_BYTES) {
        rejected.push({ ...op, reason: "size-cap", bytesNeeded: size + delta - MAX_MEMORY_BYTES });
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

  return {
    text: renderMemory(bullets, header),
    applied,
    skipped,
    rejected,
    retryHint: buildSizeCapRetryHint(rejected, size),
  };
}

/**
 * 同一轮腾位后，只重试刚才被拒绝的写入。
 *
 * roomOps 只接受 UPDATE / DELETE。新的 ADD 一律丢掉：
 * 否则模型可以用“再加一条更短的”绕过这次拒绝。
 * 不发第二次模型请求。腾完仍放不下，rejected 非空，原文里已腾出的部分保留。
 */
export function retryRejectedAdds(
  currentText: string,
  rejected: MemoryOp[],
  roomOps: MemoryOp[],
  layer: MemoryLayer,
  revoked?: RevocationsFile["revoked"],
): ApplyResult {
  const room = (roomOps ?? []).filter((op) => op.layer === layer && op.op !== "ADD");
  const made = applyMemoryOps(currentText, room, layer, revoked);
  const again = applyMemoryOps(made.text, rejected ?? [], layer, revoked);
  return {
    text: again.text,
    applied: [...made.applied, ...again.applied],
    skipped: [...made.skipped, ...again.skipped],
    rejected: again.rejected,
    retryHint: again.retryHint,
  };
}

/**
 * 写满后只再问一次模型。
 *
 * 输入必须是模型新返回的操作，不能复用第一次那批：
 * 第一次已经试过，再试同一批不会腾出新位置。
 * 只接受 UPDATE / DELETE。模型趁这次再塞 ADD，一律丢掉。
 */
export function roomOpsFromModelReply(raw: string, layer: MemoryLayer): MemoryOp[] {
  return parseMemoryDiff(raw).filter((op) => op.layer === layer && op.op !== "ADD");
}

/**
 * 写满后交回模型的唯一指令。
 *
 * 不列“建议删哪条”：那是猜测。只给容量事实和允许的操作，
 * 让模型用 UPDATE/DELETE 腾位置后再 ADD。
 */
export function buildSizeCapRetryHint(
  rejected: Array<MemoryOp & { reason: "size-cap"; bytesNeeded: number }>,
  usedBytes: number,
): string {
  if (rejected.length === 0) return "";
  const need = rejected.reduce((n, op) => n + op.bytesNeeded, 0);
  const samples = rejected
    .slice(0, 3)
    .map((op) => `${op.op} ${op.layer}: ${op.text.slice(0, 40)}`)
    .join("；");
  return [
    `记忆已满（${usedBytes}/${MAX_MEMORY_BYTES} 字节），拒绝写入 ${rejected.length} 条，至少还差 ${need} 字节。`,
    "不要再次 ADD。先 UPDATE 合并同类，或 DELETE 已失效条目，腾出空间后再写。",
    samples ? `被拒：${samples}` : "",
  ]
    .filter(Boolean)
    .join("");
}

/**
 * 丢弃被截断的尾部操作。
 *
 * ## 为什么必须有这一步
 *
 * 实测（scripts/probe-extract-quality.mjs）：模型输出被 max_tokens 截断时，
 * 最后一条 UPDATE 会以半句结尾落到磁盘上 —— 那次落盘的是
 * 「…该错误已不复」，最后两个字（"现"）被切掉。
 *
 * 半句记忆比丢失一条更糟：它看起来像完整事实，未来会话会照着它行动，
 * 而没有任何信号提示它不完整。上游无法可靠判断"是否截断"（finish_reason
 * 不是所有网关都返回），所以在**解析层**做一次结构性判断：
 *
 * 判据刻意保守（宁可少存一条，不可存半句）：
 *   · 以逗号/顿号/冒号/连字符/省略号结尾 → 显然没写完，丢弃；
 *   · 没有终止标点且长度接近 max_tokens 的痕迹 → 无法判定，保留
 *     （中文事实句常无句号，不能一律丢）。
 *
 * 只砍尾部：前面的操作格式完整、解析可信，不为一条残句连坐整批。
 */
export function dropTruncatedTail(ops: MemoryOp[]): { ops: MemoryOp[]; dropped: number } {
  if (ops.length === 0) return { ops, dropped: 0 };
  const last = ops[ops.length - 1];
  if (last.op === "DELETE") return { ops, dropped: 0 };
  const t = last.text.trim();
  if (!t) return { ops: ops.slice(0, -1), dropped: 1 };
  // 以「话没说完」的标点结尾 —— 结构上可判定不完整
  if (/[，,、；;：:—–\-]$/.test(t)) return { ops: ops.slice(0, -1), dropped: 1 };
  return { ops, dropped: 0 };
}

/** 节流：每 everyNTurns 轮最多萃取一次。 */export function shouldExtract(opts: {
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
  if (u) parts.push(`## 用户偏好与硬性要求（稳定项，非身份标签）\n${u}`);
  if (s) parts.push(`## 项目记忆\n${s}`);
  const joined = parts.join("\n\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}
