/**
 * 记忆清理 —— 逐条确认过期事实。
 *
 * ## 为什么必须逐条，不能批量
 *
 * 过期判定只说明「这条断言很久没被重新确认过」，**不等于它错了**。
 * 一条三个月前写的「pandoc 默认 reference.docx 是 Letter 纸张」如果
 * 至今没有换 pandoc 版本，它仍然是对的 —— 删掉它等于让模型重新踩坑。
 *
 * 而批量清理的危险在于：用户看着「7 条可能过期」，很难逐条读完再决定，
 * 于是倾向于「一键清掉」。清掉之后没有任何信号 —— 记忆只是变少了，
 * 少了哪几条、是不是有用的，事后无从判断。**这种丢失是静默的**。
 *
 * 所以这里刻意不提供任何批量入口：
 *   · 没有 `deleteAll` / `deleteMany`；
 *   · 没有「全选」；
 *   · 每次调用只处理**一条**，必须给出唯一匹配的原文。
 *
 * ## 删除的三个硬约束
 *
 * 1. **必须唯一匹配**。用与判重相同的归一化（`normalizeFact`）比对，
 *    命中 0 条 → 拒绝（界面数据已过期，文件早变了）；
 *    命中 ≥2 条 → 拒绝并报出条数（**绝不猜**是哪条 —— 猜错就是删错）。
 * 2. **只删那一行**。不做「解析成 bullets 再整体重渲染」：那样会把
 *    文件里的非 bullet 内容（额外的标题、说明段落）全部丢掉。
 *    记忆文件是用户可能手改过的文本，不是本程序独占的数据库。
 * 3. **删前留底**。调用方负责写备份；本模块只产出新内容，不碰磁盘。
 *
 * ## 「确认仍成立」为什么不算普通的 lastAt
 *
 * `lastAt` 由机器同步刷新（事实还在就记一次"确认"），按它算新鲜度会
 * 让**所有事实永远新鲜** —— 所以新鲜度判据用的是 `confirmedAt ?? firstAt`。
 *
 * `confirmedAt` 只由**人工确认**写入，性质与机器同步完全不同：
 * 它是"有人真的读过这一条，并且核实过它今天仍然成立"。这才是可以
 * 重置新鲜度时钟的信号。
 */

import { normalizeFact } from "./memory-domains.js";
import { freshnessOf, type FactMeta, type Freshness } from "./memory-freshness.js";

/** 一条待清理的事实（界面逐条展示的最小单元）。 */
export interface StaleItem {
  /** 事实原文（不含 `- ` 前缀）；删除与确认都以它为唯一凭据。 */
  text: string;
  /** 所属域；`general` = 通用层。 */
  domain: string;
  /**
   * 所在文件绝对路径（仅用于展示与留底，**不接受从界面传回**）。
   *
   * 空串表示无法定位文件（例如租户未配置）。这种条目**仍然列出来**
   * —— 它确实在过期，用户有权知道；但 `canDelete` 为 false，因为
   * 没有路径就无从删起，也不能靠猜。
   */
  path: string;
  /** 已存在多少天（null = 时间未知）。 */
  days: number | null;
  /** 新鲜度分级。 */
  level: Freshness;
  /** 是否曾被人工确认过（界面可据此说明"你确认过一次，又过了 N 天"）。 */
  confirmed: boolean;
  /**
   * 衰减引用得分（null = 索引不可用 / 该条不在索引里）。
   *
   * ## 为什么给清理列表加这个维度
   *
   * "过期"与"没用"是两个正交信号：一条 60 天前写的 pandoc 事实
   * 可能每天都被检索命中（关键但会变旧的），一条上周写的可能从没
   * 被需要过（新但无用）。新鲜度只回答前者；这个分数回答后者 ——
   * **分数低 + 过期**才是最该先过目的组合。
   *
   * 分数来源：RecallIndex.evictionCandidates（半衰期衰减 × 来源权重），
   * 数据是 FTS/工具检索的真实命中回写。null 时界面退化为纯时间排序，
   * 与旧行为一致。
   */
  recallScore: number | null;
  /**
   * 是否可删/可确认。
   *
   * 三种情况为 false：
   *   · 拿不到文件路径（无法定位）；
   *   · 归一化后有多条撞车（拒绝猜）；
   *   · 时间未知（没有过期依据，本来也不该出现在列表里）。
   *
   * 界面据此把按钮置灰并说明原因 —— 让按钮点了报错是最差的形态：
   * 用户会反复点、以为是网络问题。
   */
  canAct: boolean;
}

/** 删除计划（纯计算，不碰磁盘）。 */
export interface DeletionPlan {
  ok: boolean;
  /** 失败原因（ok=false 时必有）。 */
  reason?: string;
  /** 成功时的新文件内容。 */
  newContent?: string;
  /** 被删掉的那一行（原样，含 `- ` 前缀）。 */
  removedLine?: string;
  /** 唯一化匹配前的命中条数（用于诊断"为什么拒绝"）。 */
  matchCount: number;
}

/**
 * 规划删除一条事实。
 *
 * 返回 ok=false 时**调用方不得写盘** —— 这是本函数的主要价值：
 * 把"该不该删"的判断全部集中在一处、可单测，而不是散落在 IPC 处理里。
 */
export function planBulletDeletion(content: string, target: string): DeletionPlan {
  const want = normalizeFact(target);
  if (!want) {
    return { ok: false, reason: "目标为空，无法定位要删哪一条", matchCount: 0 };
  }

  const lines = String(content ?? "").split("\n");
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*-\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (normalizeFact(m[1]) === want) hits.push(i);
  }

  if (hits.length === 0) {
    return {
      ok: false,
      reason: "文件里已经没有这条事实（界面数据可能已过期，请刷新后重试）",
      matchCount: 0,
    };
  }
  if (hits.length > 1) {
    /*
     * 归一化后撞车：两条事实只差标点/空白。
     * 此时无法判断用户指的是哪一条 —— 宁可拒绝，也不能删错。
     */
    return {
      ok: false,
      reason: `匹配到 ${hits.length} 条仅标点/空白不同的事实，拒绝猜测要删哪一条`,
      matchCount: hits.length,
    };
  }

  const removedLine = lines[hits[0]];
  const next = lines.slice();
  next.splice(hits[0], 1);
  return {
    ok: true,
    newContent: next.join("\n"),
    removedLine,
    matchCount: 1,
  };
}

/**
 * 规划「确认仍成立」。
 *
 * 只写 `confirmedAt`，**不动** `firstAt`：
 *   · `firstAt` 是"这条断言何时开始存在"，是事实，不该被覆盖；
 *   · `confirmedAt` 是"何时被人工核实过"，可反复刷新。
 *
 * 新鲜度按 `confirmedAt ?? firstAt` 判（见 memory-freshness.ts），
 * 所以确认之后这条会重新变"新鲜"，直到再过 30 天。
 */
export function planConfirm(
  meta: FactMeta | undefined,
  text: string,
  now: string = new Date().toISOString(),
): FactMeta {
  /*
   * 没有历史记录时（手改过 / 索引丢失），firstAt 只能取 now。
   * 这是本模块唯一"编时间"的地方，且语义是诚实的：
   * 人工确认发生在 now，从这一刻起它确实成立。
   */
  const firstAt = meta?.firstAt && !Number.isNaN(Date.parse(meta.firstAt)) ? meta.firstAt : now;
  return {
    firstAt,
    lastAt: meta?.lastAt || firstAt,
    confirmedAt: now,
  };
}

/**
 * 从一组事实里挑出需要人工过目的（aging + stale）。
 *
 * ## 为什么把 aging 也算进来
 *
 * 界面上原本只显示 stale（≥30 天）。但 7~30 天这个区间正是"该看一眼
 * 但还没到危险线"的位置 —— 完全不提，用户只会在它变成 stale 时才
 * 一次看到一堆、更倾向于批量清掉。提前露出几条，逐条确认才可持续。
 *
 * 时间未知（unknown）不列出：没有依据说明它过期，列出来只是噪音。
 */
export function selectCurationItems(
  facts: Array<{ text: string; domain: string; path?: string }>,
  metaFacts: Record<string, FactMeta>,
  fingerprint: (text: string) => string,
  now: Date = new Date(),
  /** 归一化文本 → 衰减引用得分（可选；缺省 = 无召回数据，纯时间排序）。 */
  recallScores?: Map<string, number>,
): StaleItem[] {
  /*
   * 先按归一化分组，用于判断"能不能确定是哪一条"。
   * 只在本函数内算一次：若留给界面或删除时再算，容易出现
   * "列表里显示可删、点下去说撞车"的不一致。
   */
  const byNorm = new Map<string, number>();
  for (const f of facts ?? []) {
    const k = normalizeFact(f.text);
    if (!k) continue;
    byNorm.set(k, (byNorm.get(k) ?? 0) + 1);
  }

  const out: StaleItem[] = [];
  for (const f of facts ?? []) {
    const key = fingerprint(f.text);
    const m = key ? metaFacts[key] : undefined;
    const { level, days } = freshnessOf(m, now);
    if (level !== "aging" && level !== "stale") continue;
    const p = String(f.path ?? "");
    const dup = (byNorm.get(normalizeFact(f.text)) ?? 0) > 1;
    // 得分按归一化文本查：指纹对空白/标点敏感，归一化键更稳（与撞车判定同键）
    const score = recallScores?.get(normalizeFact(f.text));
    out.push({
      text: f.text,
      domain: f.domain,
      path: p,
      days,
      level,
      confirmed: Boolean(m?.confirmedAt),
      recallScore: typeof score === "number" ? score : null,
      /* 有路径、且能唯一定位才允许操作 */
      canAct: Boolean(p) && !dup,
    });
  }
  /*
   * 排序：过期 + 低引用的排最前 —— 它们是"时间说旧了、使用说没用"
   * 的双重信号，最该先人工过目。同分（或都无分数）时按旧行为取更旧
   * 的优先。null 分数视为"中等偏高"（0.5）：没有召回数据不等于没用，
   * 不能把时间未知排序的旧条目顶到最前。
   */
  const rank = (it: StaleItem): number => it.recallScore ?? 0.5;
  out.sort((a, b) => {
    const byScore = rank(a) - rank(b);
    if (Math.abs(byScore) > 1e-9) return byScore;
    return (b.days ?? -1) - (a.days ?? -1);
  });
  return out;
}
