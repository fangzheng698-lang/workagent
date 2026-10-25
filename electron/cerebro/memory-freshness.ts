/**
 * 记忆新鲜度 —— 每条事实「何时写入 / 何时最后确认」的元数据。
 *
 * ## 为什么需要（问题有多具体）
 *
 * 模型读记忆时看到的是一串没有时间的断言：
 *
 *   - pandoc 默认 reference.docx 是 Letter 纸张、无页眉页脚部件…
 *   - 本机 LibreOffice 用户 profile 已损坏…
 *
 * 它无法判断哪条是昨天的、哪条是三个月前的。而记忆里最危险的不是
 * "不知道"，是"以为是新的"：一条三个月前成立、后来被证伪的事实，
 * 会以和新事实完全相同的语气被读进去，然后照着它行动。
 *
 * Claude Code 的做法是在 frontmatter 记 `modified` 时间戳，明确说明
 * 「时间戳会向你以及读回记忆时的 Claude 显示该事实的新旧程度」。
 *
 * ## 为什么不做文件级时间戳（本机实测后否掉）
 *
 * 最省事的做法是取文件 mtime。但记忆是**持续累加**的：每 ADD 一条，
 * 整个文件的 mtime 就被刷新。三天前写的那条和刚刚写的那条会显示成
 * 同一个时间 —— 这不是新鲜度信号，是「假新鲜」，比没有更糟：
 * 它给了模型一个错误的确定性。
 *
 * 本机实测：`MEMORY.md` 1451B / 8 条，mtime 全是同一时刻；而其中
 * 「pandoc reference.docx」那条明显比「附录 B 有 8 项待确认」要旧。
 * 文件级时间表达不出这个差别。
 *
 * ## 为什么不把时间写进事实行（会破坏去重与域认领）
 *
 * 事实文本被两处逻辑依赖：
 *   · `applyMemoryOps` 的去重（`bullets.includes(op.text)`）
 *   · `retainUnclaimedGeneral` 的域认领比对（`normalizeFact`）
 *
 * `normalizeFact` 只剥空白与标点，**不剥数字**。若把时间写成
 * `- 事实文本 <!-- t:2026-10-25 -->`，归一化后变成
 * `事实文本t20261025` ≠ 原来的 `事实文本`，于是：
 *   · 同一条事实被判成两条 → 通用层剔不掉 → 重复注入；
 *   · 模型 ADD 同一件事时被判"新条目" → 记忆单调膨胀。
 *
 * 所以时间戳**完全不进事实文件**，改用旁挂索引（见下）。
 *
 * ## 旁挂索引的形态
 *
 * `<memory>/.meta.json`：
 *
 *   { "version": 1, "facts": { "<指纹>": { "firstAt": ISO, "lastAt": ISO } } }
 *
 * 指纹 = `normalizeFact(事实文本)` 的短哈希。这样：
 *   · 事实文件保持纯净，既有全部逻辑一行都不用改；
 *   · 标点/空白变化不影响匹配（归一化后再哈希）；
 *   · 用户手改文案 → 指纹失配 → 该条显示"时间未知"，**诚实降级**
 *     而不是编一个时间出来；
 *   · 索引文件损坏/丢失 → 全部显示未知，不影响记忆本身可用。
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** 单条事实的时间元数据。 */
export interface FactMeta {
  /** 首次出现时间（ISO）。 */
  firstAt: string;
  /**
   * 最后一次被**机器**写入/同步的时间（ISO）。
   *
   * ⚠️ 不参与新鲜度判定 —— 它由 `syncMeta` 机械刷新（事实还在就记一次），
   * 按它算会让所有事实永远"新鲜"。留作排查用（能看出被反复确认过）。
   */
  lastAt: string;
  /**
   * 最后一次**人工**确认为"仍然成立"的时间（ISO）。
   *
   * 与 `lastAt` 的区别是本字段存在的全部理由：
   *   · `lastAt` = 机器看到它还在，不代表内容正确；
   *   · `confirmedAt` = 有人真的读过并核实过，可以重置新鲜度时钟。
   *
   * 缺省不存在（历史事实 / 从未确认过）。
   */
  confirmedAt?: string;
}

export interface MemoryMetaFile {
  version: 1;
  facts: Record<string, FactMeta>;
}

/** 索引文件名（与事实文件同级，带前导点避免被当事实文件扫描）。 */
export const META_FILENAME = ".meta.json";

/**
 * 事实指纹。
 *
 * ## 为什么用归一化后再哈希，而不是直接哈希原文
 *
 * 同一条事实在不同轮次被写出时，标点常有差异（`。` vs 无、全角 vs 半角、
 * 中间多一个空格）。按原文哈希会把它们当成不同事实，于是每次都算"新增"，
 * 首次时间被不断重置 —— 那就完全失去了"这条有多旧"的意义。
 *
 * 与 `normalizeFact` 用同一套归一化规则（小写 + 去空白/标点/符号），
 * 保证"判重"与"判新旧"对同一条事实的看法一致。
 *
 * 长度取 16 位十六进制：本机量级下（数百条）碰撞概率可忽略，且短到
 * 能放进 JSON 键而不臃肿。
 */
export function factFingerprint(text: string): string {
  const normalized = String(text ?? "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
  if (!normalized) return "";
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

/** 空索引。 */
export function emptyMeta(): MemoryMetaFile {
  return { version: 1, facts: {} };
}

/**
 * 读取索引。任何异常都返回空索引（fail-open）。
 *
 * 读不到索引只意味着"时间未知"，不该让记忆不可用 —— 这是本条链路
 * 最重要的容错姿态。
 */
export function readMeta(filePath: string): MemoryMetaFile {
  try {
    if (!fs.existsSync(filePath)) return emptyMeta();
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<MemoryMetaFile> | null;
    if (!raw || typeof raw !== "object" || typeof raw.facts !== "object" || raw.facts === null) {
      return emptyMeta();
    }
    const facts: Record<string, FactMeta> = {};
    for (const [k, v] of Object.entries(raw.facts as Record<string, unknown>)) {
      if (!k || typeof v !== "object" || v === null) continue;
      const m = v as Partial<FactMeta>;
      /* 只接受可解析的时间；坏值直接丢，不往下游传 NaN/Invalid Date */
      if (typeof m.firstAt !== "string" || Number.isNaN(Date.parse(m.firstAt))) continue;
      const lastAt = typeof m.lastAt === "string" && !Number.isNaN(Date.parse(m.lastAt)) ? m.lastAt : m.firstAt;
      const out: FactMeta = { firstAt: m.firstAt, lastAt };
      /* 坏的人工确认时间丢弃（而不是整条丢弃）—— 最坏退回"未确认" */
      if (typeof m.confirmedAt === "string" && !Number.isNaN(Date.parse(m.confirmedAt))) {
        out.confirmedAt = m.confirmedAt;
      }
      facts[k] = out;
    }
    return { version: 1, facts };
  } catch {
    return emptyMeta();
  }
}

/** 写索引。失败返回 false（调用方决定要不要告知，绝不抛）。 */
export function writeMeta(filePath: string, meta: MemoryMetaFile): boolean {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
    return true;
  } catch {
    return false;
  }
}

/**
 * 把当前事实集合同步进索引。
 *
 * 规则：
 *   · 已有指纹 → **保留 firstAt**，刷新 lastAt（内容没变就是"再次确认"）
 *   · 新指纹   → firstAt = lastAt = now（首次出现）
 *   · 已消失的指纹 → **保留**而不是删除
 *
 * ## 为什么消失的也要保留
 *
 * 用户可能临时删掉一条、过几天又加回来（或萃取误删后恢复）。此时
 * "这条其实三周前就有了"比"刚刚新增"更接近事实。删掉索引会让它
 * 重新变成"崭新"，反而助长记忆膨胀的错觉。
 *
 * 索引体积可忽略（每条 ~60 字节），不做清理。
 *
 * ## ⚠️ 必须原样保留 confirmedAt
 *
 * 这一点极易写错：如果重建对象时只写 `{ firstAt, lastAt }`，那么
 * 用户手工确认过的条目会在**下一次机器同步时被静默抹掉**，重新变成
 * 过期。而且没有任何提示 —— 用户只会觉得"我确认了怎么又跳出来了"，
 * 然后再确认、再被抹掉。这类"状态被后台覆盖"的 bug 最难查，
 * 因为它只在特定时序下出现（先确认、后有萃取同步）。
 */
export function syncMeta(
  meta: MemoryMetaFile,
  facts: string[],
  now: string = new Date().toISOString(),
): { meta: MemoryMetaFile; added: number; touched: number } {
  const next: MemoryMetaFile = { version: 1, facts: { ...meta.facts } };
  let added = 0;
  let touched = 0;
  for (const f of facts ?? []) {
    const key = factFingerprint(f);
    if (!key) continue;
    const prev = next.facts[key];
    if (prev) {
      next.facts[key] = {
        firstAt: prev.firstAt,
        lastAt: now,
        /* 人工确认是独立信号，机器同步无权清除 */
        ...(prev.confirmedAt ? { confirmedAt: prev.confirmedAt } : {}),
      };
      touched += 1;
    } else {
      next.facts[key] = { firstAt: now, lastAt: now };
      added += 1;
    }
  }
  return { meta: next, added, touched };
}

/** 新鲜度分级。 */
export type Freshness = "unknown" | "fresh" | "aging" | "stale";

/** 分级阈值（天）。 */
export const FRESH_DAYS = 7;
export const STALE_DAYS = 30;

/**
 * 判断一条事实的新鲜度。
 *
 * ## 判据顺序：confirmedAt → firstAt
 *
 * `lastAt` 会在每次萃取同步时被刷新（因为事实还在，就记一次"确认"）。
 * 如果按它算，**所有事实永远都是新鲜的** —— 那我们做的这件事就没有意义。
 *
 * 所以基准取 `firstAt`（"这条断言何时开始成立"）。但有两种情况需要修正：
 *
 *   · `confirmedAt` 存在 → 用它。人工核实过"今天仍然成立"，从那一刻起
 *     重新计时是正确的：这类事实确实被验证过，不该继续被标成过期。
 *     没有这一步，"确认仍成立"按钮按了等于没按 —— 界面提示消失不了，
 *     用户会以为功能坏了，然后转向批量删除。
 *   · `firstAt` 本身没有权威性可言（它是机器第一次看到它的时间），
 *     但在没有人工信号时它是唯一可用的信息，保留它。
 *
 * `lastAt` 始终不参与判定。
 */
export function freshnessOf(
  meta: FactMeta | undefined,
  now: Date = new Date(),
): { level: Freshness; days: number | null } {
  if (!meta) return { level: "unknown", days: null };
  const basis = pickBasis(meta);
  if (!basis) return { level: "unknown", days: null };
  const days = Math.floor((now.getTime() - basis) / 86_400_000);
  if (days < FRESH_DAYS) return { level: "fresh", days };
  if (days < STALE_DAYS) return { level: "aging", days };
  return { level: "stale", days };
}

/**
 * 选新鲜度的计时起点（毫秒时间戳；null = 无从判断）。
 *
 * 优先 `confirmedAt`（人工核实）；没有则 `firstAt`（首次写入）。
 * 抽成函数是因为 `freshnessOf` 与界面展示需要**同一套**判断，
 * 各写一份必然漂移。
 */
export function pickBasis(meta: FactMeta | undefined): number | null {
  if (!meta) return null;
  const c = meta.confirmedAt ? Date.parse(meta.confirmedAt) : NaN;
  if (!Number.isNaN(c)) return c;
  const f = Date.parse(meta.firstAt);
  return Number.isNaN(f) ? null : f;
}

/** 天数 → 人话（用于注入标注）。 */
function humanDays(days: number): string {
  if (days < 14) return `${days} 天前`;
  const weeks = Math.round(days / 7);
  if (days < 60) return `约 ${weeks} 周前`;
  return `约 ${Math.round(days / 30)} 个月前`;
}

/**
 * 为一条事实生成注入用的时间标注。返回空串表示不标注。
 *
 * ## 为什么不给每条都标（这是关键取舍）
 *
 * 每条都加 "（3 天前）" 会有两个代价：
 *   · 占预算：100 条事实会多出 ~600 字符，而记忆预算是硬上限；
 *   · 稀释注意力：全是时间戳时，模型会忽略那些真正过期的。
 *
 * 所以只标**可能已经不可信**的：≥ 7 天给个轻提示，≥ 30 天明确要求
 * 使用前核实。7 天内的不标 —— 它们几乎不可能过期，标了只是噪音。
 *
 * 时间未知（手改过 / 索引丢失）也不标：编不出时间就保持沉默，
 * 不假装知道。
 *
 * ## 措辞区分"记录"与"核实"
 *
 * 计时起点可能是 `firstAt`（机器第一次看到）或 `confirmedAt`（人工核实）。
 * 两者对模型的意义不同：前者只说明"它存在很久了"，后者说明"有人查过
 * 它当时是对的，但之后又过了这么久"。混用同一句话会让模型误判。
 */
export function freshnessNote(
  meta: FactMeta | undefined,
  now: Date = new Date(),
): string {
  const { level, days } = freshnessOf(meta, now);
  if (level === "unknown" || level === "fresh" || days === null) return "";
  const basisIsConfirmed = Boolean(meta?.confirmedAt) && !Number.isNaN(Date.parse(meta!.confirmedAt!));
  const head = basisIsConfirmed ? `${humanDays(days)}核实过` : `${humanDays(days)}记录`;
  if (level === "aging") return `（${head}）`;
  return `（${head}，可能已过时，使用前建议核实）`;
}

/**
 * 剥离一条事实末尾的时间标注。
 *
 * ## 用途
 *
 * 1. 注入渲染后、需要拿"纯事实"做别的事时（例如预算按字节算不能把
 *    标注算进去，否则标注会挤掉真实内容）；
 * 2. 单测里的"与改造前逐字节一致"断言：剥掉标注后必须与旧实现完全相同，
 *    这样才既保留原断言的保护力，又允许新增标注。
 *
 * ## 正则必须与 freshnessNote 的措辞同步
 *
 * 标注有两种措辞（`…记录` / `…核实过`）。这里用「以全角括号结尾、
 * 内容含"记录"或"核实"」来匹配，而**不是**只认"记录" —— 否则
 * 人工确认过的条目会剥不掉，导致它的标注被当成事实正文计入预算。
 * 改措辞时务必同步改这里（单测里有对应用例守着）。
 */
export function stripFreshnessNote(text: string): string {
  return String(text ?? "").replace(/（[^（）]*(?:记录|核实)[^（）]*）$/, "").trimEnd();
}
