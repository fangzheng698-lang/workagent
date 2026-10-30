/**
 * 语义召回 provider 插槽 —— 本地词法召回的可选外挂接缝。
 *
 * ## 为什么现在只有接口、没有实现（2026-10-30 决策）
 *
 * Cortex 的召回主力是 FTS5(trigram) + LIKE 回退（memory-recall.ts），
 * 全程零语义。语义能力（模糊联想、用户建模、跨机器同步）的候选是
 * Mem0 / Honcho 这类外部 provider，但评估结论是**暂不接入**：
 *
 *   · Mem0 的本地 MCP 路径（OpenMemory）已 sunset 并从 monorepo 删除
 *     （2026-07-29），现在只剩托管云，与桌面端本地优先原则冲突；
 *   · self-hosted server 需要 Postgres+pgvector+LLM key 整套栈；
 *   · 评测基线（verify-memory-recall）尚未证明词法命中率不够。
 *
 * 所以这里只固化**接缝的形状**：未来写一个 `Mem0Provider` 或
 * `HonchoProvider` 实现这个接口，塞进 PiRuntime 即可生效，
 * 核心链路一行不改。接口由 verify-memory-provider.mjs 门禁锁定，
 * 防止"留了插槽但接不进去"。
 *
 * ## 契约要点
 *
 *   1. **异步**：语义 provider 必然是网络/模型调用，接口全 async；
 *   2. **fail-open**：provider 挂了返回空数组，绝不抛进主链路 ——
 *      外挂是增益，不能反过来弄丢本地召回；
 *   3. **合并时本地优先**：本地命中的条目排在 provider 条目前面
 *      （本地是"确定存在"的，外部是"可能相关"的），并按归一化文本
 *      去重 —— provider 与本地索引常会命中同一条事实；
 *   4. **来源可溯**：provider 条目带 provider 名，UI 与日志能区分
 *      "这条是本机算出来的"还是"外部服务给的"。
 */

export interface SemanticHit {
  /** 事实/记忆正文。 */
  text: string;
  /** 相关性分数。**越大越相关**（与 bm25 的越小越相关相反，统一在本层转换）。 */
  score: number;
  /** provider 名（"mem0" / "honcho" / ...），UI 展示与日志溯源用。 */
  provider: string;
  /** provider 侧的可选元数据（时间戳、原始 id 等），原样透传。 */
  meta?: Record<string, unknown>;
}

/**
 * 语义召回 provider 接口。
 *
 * 实现方注意：
 *   · `recall` 拿到的是**已经过 parseRecallQuery 改写**的检索词与
 *     时间下界 —— provider 不必重复做时间解析，但可以忽略它们；
 *   · 返回空数组 = "这次没有可补充的"，不是错误；
 *   · 超时控制由实现自理（建议 ≤ 2s，超过宁可返回空）。
 */
export interface SemanticRecallProvider {
  /** 人类可读名，日志与合并去重时用。 */
  readonly name: string;
  /** 语义检索。query 已改写，sinceMs 可能携带来时间锚定（可忽略）。 */
  recall(query: string, opts?: { limit?: number; sinceMs?: number | null }): Promise<SemanticHit[]>;
}

/**
 * 合并本地命中与 provider 命中。
 *
 * ## 规则
 *
 *   1. **分块排序 + provider 保留位**：本地命中是"索引里确实有"的，
 *      provider 是"语义猜测可能相关"的。**刻意不做分数混排** ——
 *      本地 score 是 bm25（负值，越小越相关），provider score 通常是
 *      相似度（0~1，越大越相关），两套标尺没有公共零点，混排出来的
 *      顺序是伪精确。块内维持来源自身的排序；评测基线将来若给出
 *      可用的换算，再改混排不迟。
 *      provider 保留位 = max(1, floor(limit/4))：本地结果装满列表时
 *      也至少给语义补充留 1 个位置 —— 否则插槽形同虚设（本地 8 条
 *      恒定把 provider 全挤出，接与不接没有任何区别）。
 *   2. **归一化去重**：两边命中同一条事实只留本地版（provider 文本
 *      常被模型转写过，本地的才是与磁盘一致的原文）；
 *   3. **截断在合并后**：limit 作用于合并结果。
 *
 * `normalize` 由调用方注入（Cortex 用 memory-domains 的 normalizeFact），
 * 本模块不依赖具体实现 —— 纯函数、可独立单测。
 */
export function mergeProviderFacts(
  local: Array<{ text: string; score: number }>,
  providerHits: SemanticHit[],
  normalize: (text: string) => string,
  limit: number,
): Array<{
  text: string;
  score: number;
  origin: "local" | "provider";
  provider?: string;
}> {
  const cap = Math.max(1, limit);
  const seen = new Set<string>();
  const localClean: Array<{ text: string; score: number }> = [];
  for (const l of local ?? []) {
    if (!l || typeof l.text !== "string" || !l.text.trim()) continue;
    const key = normalize(l.text);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    localClean.push({ text: l.text, score: Number(l.score) || 0 });
  }
  // provider 侧：过滤垃圾 + 去重（与本地撞车的条目丢弃 —— 留本地原文）
  const providerClean: Array<SemanticHit> = [];
  for (const h of providerHits ?? []) {
    if (!h || typeof h.text !== "string" || !h.text.trim()) continue;
    const key = normalize(h.text);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    providerClean.push(h);
  }
  if (providerClean.length === 0) {
    // 没有语义补充：纯本地，截断即可
    return localClean.slice(0, cap).map((l) => ({ ...l, origin: "local" as const }));
  }
  const providerQuota = Math.min(providerClean.length, Math.max(1, Math.floor(cap / 4)));
  const localQuota = cap - providerQuota;
  const out: Array<{ text: string; score: number; origin: "local" | "provider"; provider?: string }> = [];
  for (const l of localClean.slice(0, localQuota)) {
    out.push({ text: l.text, score: l.score, origin: "local" });
  }
  for (const h of providerClean.slice(0, providerQuota)) {
    out.push({
      text: h.text,
      score: Number(h.score) || 0,
      origin: "provider",
      ...(h.provider ? { provider: h.provider } : {}),
    });
  }
  return out;
}

/**
 * 安全调用 provider：包一层 try + 可选超时。
 *
 * 为什么单独一个函数而不是让调用方 try：fail-open 的纪律必须
 * 集中在一处 —— 三个月后有人新接一个 provider，不应该靠记住
 * "调用处要包 try"来保证主链路不被外挂拖挂。
 */
export async function recallViaProvider(
  provider: SemanticRecallProvider,
  query: string,
  opts: { limit?: number; sinceMs?: number | null; timeoutMs?: number } = {},
): Promise<SemanticHit[]> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      provider.recall(query, { limit: opts.limit, sinceMs: opts.sinceMs ?? null }),
      new Promise<SemanticHit[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}
