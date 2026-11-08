/**
 * 记忆注入的**预算控制**（纯逻辑，无 IO，可直接单测）。
 *
 * ## 为什么需要这一层
 *
 * 实测（2026-10-25）发现 `readMemory()` 的结构性缺陷：
 * 它对**每一个**域文件各切 16KB 再拼接，**没有总量上限**。
 * 一个声明了 3 个域的智能体最坏会注入 144KB 记忆 —— 而它本该
 * 只占窗口的百分之几。域越分越多时，这个洞会线性放大。
 *
 * 更隐蔽的是三件事，全部是静默的：
 *
 *   1. `.slice(0, 16*1024)` 按 UTF-16 码元硬切，中文会切在字符中间，
 *      注入一段残句。写入侧按字节（`Buffer.byteLength`）判定，
 *      两侧口径不同 —— 一个"没超写入上限"的文件仍可能被读侧截断。
 *   2. 被切掉的条目**完全不告知模型**，它以为自己看全了记忆。
 *      这比"没有记忆"更危险：模型会基于不完整的事实下结论，且不自知。
 *   3. 丢弃顺序按文件拼接顺序（域顺序），与"哪条更重要"无关。
 *
 * ## 设计原则
 *
 * · **整条丢弃，不切字符**：记忆条目是事实单元，半条事实是错误信息。
 * · **显式告知**：超预算时在结尾写明省略了几条、去哪看全文。
 * · **fail-open**：预算只用于裁剪，绝不因为超预算而整体不注入。
 * · **不碰 Pi**：这是 cerebro 自己的注入块，与 Pi 的工具截断互不干扰。
 */

/** 一条待注入的记忆事实。 */
export interface MemoryFact {
  /** 事实正文（不含 `- ` 前缀）。 */
  text: string;
  /** 来源域；`general` 表示通用层。 */
  domain: string;
  /**
   * 注入时附在事实后面的时间标注（如「（40 天前记录，可能已过时…）」）。
   *
   * ## 为什么单独一个字段，而不是拼进 text
   *
   * 两个硬理由：
   *   1. **预算要按纯事实算**：标注是元信息，占了预算就会挤掉真实内容。
   *      若拼进 text，100 条事实多出的标注可能吃掉 600+ 字节，而预算是
   *      硬上限 —— 结果是"为了提示过时，反而挤掉了新事实"。
   *   2. **去重要按纯事实算**：`normalizeFact` 会把标注里的数字当内容，
   *      同一条事实带不带标注会被判成两条。
   *
   * 渲染时才拼接（见 readMemory）。空串 = 不标注。
   */
  freshness?: string;
  /**
   * 这条事实所在文件的绝对路径。
   *
   * ## 为什么由收集端填
   *
   * 逐条清理必须知道"删哪个文件里的哪一行"。这信息只有收集时才知道
   * （域文件 vs 通用层）。若清理时再靠 domain 反推路径，就出现了
   * 第二份"域 → 文件"的映射 —— 两份映射迟早漂移，症状是删到了
   * 另一个文件、或者删不掉。所以在这里一次性带上。
   *
   * 注意：路径**只用于内部定位**，绝不接受从界面回传（见 memory-curation）。
   */
  path?: string;
}

/** 裁剪结果。 */
export interface BudgetResult {
  /** 实际注入的事实（顺序与输入一致）。 */
  kept: MemoryFact[];
  /** 因预算被省略的条目数。 */
  omitted: number;
  /** 实际注入的字节数（UTF-8）。 */
  usedBytes: number;
  /** 本次预算上限。 */
  limitBytes: number;
  /** 是否发生了裁剪。 */
  truncated: boolean;
  /** 省略提示（无裁剪时为空串）；由调用方决定挂在哪。 */
  notice: string;
}

/**
 * 默认预算：24KB。
 *
 * 为什么是 24KB 而不是 16KB：单条中文事实约 100–200 字节，
 * 24KB 约容纳 120–240 条事实，已远超"人能维护的规模"。
 * 上限的作用是**兜住异常增长**，不是压榨正常用量 ——
 * 设得太紧会让用户正常的记忆被无故裁掉，那是另一种伤害。
 */
export const DEFAULT_MEMORY_BUDGET_BYTES = 24 * 1024;

/**
 * 给一组事实套上字节预算。
 *
 * ## 保留策略：按域轮流取，而不是顺序填满
 *
 * 顺序填满的后果：若通用层条目多，后面的域条目一条都进不来 ——
 * 而域条目往往更具体、更该被本域智能体看到。这里按域轮转取，
 * 保证每个域都能分到预算，且**域内按原顺序**（原顺序是人工维护的
 * 优先级，不能打乱）。
 *
 * ## 为什么计入的是 `- text\n` 而不是裸 text
 *
 * 渲染时会加 `- ` 前缀与换行。按裸文本算会在边界处多放一两条，
 * 让"预算"名不副实。按实际渲染后的字节算，预算才是真实预算。
 */
export function applyMemoryBudget(
  facts: MemoryFact[],
  limitBytes: number = DEFAULT_MEMORY_BUDGET_BYTES,
): BudgetResult {
  const list = Array.isArray(facts) ? facts.filter((f) => f && typeof f.text === "string" && f.text.trim()) : [];
  const total = list.length;

  // 预算无效（负数/NaN）时按无上限处理：宁可多注入，不要静默清空记忆。
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    const used = list.reduce((n, f) => n + byteLen(f.text), 0);
    return { kept: list, omitted: 0, usedBytes: used, limitBytes, truncated: false, notice: "" };
  }

  // 分组：保持域首次出现的顺序，域内保持原序
  const groups = new Map<string, MemoryFact[]>();
  for (const f of list) {
    const d = typeof f.domain === "string" && f.domain.trim() ? f.domain.trim() : "general";
    const arr = groups.get(d);
    if (arr) arr.push(f);
    else groups.set(d, [f]);
  }

  const kept: MemoryFact[] = [];
  let used = 0;
  const cursors = new Map<string, number>();
  for (const d of groups.keys()) cursors.set(d, 0);

  /**
   * 轮转取用：每轮每个域各取一条，直到预算用尽或全部取完。
   *
   * 用 `progress` 判断是否还有进展 —— 若一整轮都没取到（预算耗尽），
   * 立即退出，避免在大量域上空转。
   */
  let progress = true;
  while (progress) {
    progress = false;
    for (const [domain, arr] of groups) {
      const i = cursors.get(domain) ?? 0;
      if (i >= arr.length) continue;
      const fact = arr[i];
      const cost = byteLen(fact.text);
      if (used + cost > limitBytes) {
        // 该域后续条目更大或更小不可知，但按原序应当停在这里：
        // 跳过这条去取更小的会打乱人工维护的优先级。标记取尽。
        cursors.set(domain, arr.length);
        continue;
      }
      kept.push(fact);
      used += cost;
      cursors.set(domain, i + 1);
      progress = true;
    }
  }

  const omitted = total - kept.length;
  const truncated = omitted > 0;
  const domains = [...groups.keys()];
  const notice = truncated
    ? `记忆注入已裁剪：本次省略 ${omitted} 条（共 ${total} 条，超出 ${limitBytes} 字节预算）。` +
      `未注入的事实仍完整保留在磁盘：通用层 memory/MEMORY.md` +
      (domains.filter((d) => d !== "general").length > 0
        ? `，域层 memory/domains/<域>.md（本智能体域：${domains.filter((d) => d !== "general").join("、")}）`
        : "") +
      `。需要时用 read 工具直接查看原文，不要假设记忆只有这些。`
    : "";

  return { kept, omitted, usedBytes: used, limitBytes, truncated, notice };
}

/** 渲染后一条事实的实际字节数（`- text\n`）。 */
function byteLen(text: string): number {
  return Buffer.byteLength(`- ${text}\n`, "utf8");
}
