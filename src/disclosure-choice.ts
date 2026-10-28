/**
 * 折叠的确定性模型 —— 显式选择 / 阅读保护 / 自动默认，三者必须分开。
 *
 * ## 为什么重写
 *
 * 原来的 `ProcessBlock` 用 `touched: useRef(false)` 记"用户是否动过"，
 * 动过之后就永久停止自动折叠：
 *
 * ```ts
 * const touched = useRef(false);
 * useEffect(() => { if (done && !touched.current) setOpen(false); }, [done]);
 * const onClick = () => { touched.current = true; setOpen(!open); };
 * ```
 *
 * 这个写法把**两个不同的东西压成了一个布尔**：
 *
 *   1. 用户明确要求「这一层关着」—— 这是意图，应该保留
 *   2. 用户此刻**正在读**这一层的内容 —— 这是状态，会自己消失
 *
 * 压在一起后，第 2 种被永久化成第 1 种：用户只是点开看了一眼，
 * 或者只是选中了一行字，自动折叠就从此在这块 UI 的生命周期里失效。
 * 症状是"折叠行为时灵时不灵，重开才好"。
 *
 * pi-desktop 踩过同一个坑并在 `transcript/disclosure.tsx` 里修掉，
 * 核心是把两者拆开：
 *
 *   · **显式选择**（`Choice`）：写进 map，按 `key` 索引，永久有效。
 *     只对**这一层**生效，绝不钉住祖先层。
 *   · **阅读保护**（`reading`）：从 DOM 现算（焦点/选区是否在层内），
 *     **不是**持久状态。离开这一层，控制权立刻交还自动规则。
 *
 * ## 为什么单独一个文件
 *
 * 门禁要能直接 import 真代码验证决策表（见 `scripts/verify-disclosure.mjs`）。
 * 所以这里零依赖、无 JSX、无 React —— 只有纯函数。
 */

/** 一层折叠体的显式选择。只存"用户真的点过"的层。 */
export type DisclosureChoice = {
  open: boolean;
  /**
   * 触发这次选择的搜索请求序号。
   *
   * 用于"搜索结果定位到某一行时自动展开祖先路径"，但同时要保证
   * **重复回放同一次搜索不会反复覆盖用户后来的手动关闭**。
   */
  revealRequest?: number;
};

export type DisclosureState = {
  /** 显式选择，按 key 索引。没有条目 = 用户没表过态。 */
  choices: Map<string, DisclosureChoice>;
  /** 当前正在被阅读的层（DOM 派生，不持久化）。 */
  reading: Set<string>;
};

/** 折叠体的层级 key。同类同 id 才相等 —— 跨轮的同名工具不会互相影响。 */
export function disclosureKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

/**
 * 算一层的实际开合状态。
 *
 * 优先级从高到低：
 *   1. 显式选择 —— 用户说了算
 *   2. 阅读保护 —— 自动关闭必须让路给正在读的人
 *   3. 自动默认 —— 由 `turnStartsOpen` 这类规则给出
 *
 * 三者**互不写入**：读保护不产生 choice，自动默认也不产生 choice。
 * 这是这个模型唯一的硬约束，破坏它就会退回到 `touched` 那种粘滞行为。
 */
export function resolveOpen(
  key: string,
  automaticOpen: boolean,
  state: DisclosureState,
): boolean {
  const choice = state.choices.get(key);
  if (choice) return choice.open;
  if (state.reading.has(key)) return true;
  return automaticOpen;
}

/** 用户点击 header：记一条显式选择。 */
export function setChoice(
  state: DisclosureState,
  key: string,
  open: boolean,
  revealRequest?: number,
): DisclosureState {
  const prev = state.choices.get(key);
  /**
   * 手动选择要**继承**已有的 revealRequest 世代。
   *
   * 这不是细节，是"搜索不反复覆盖用户操作"的必要条件：
   *
   *   1. 搜索命中 → revealFor(key, 7) → { open: true, revealRequest: 7 }
   *   2. 用户把这条关掉 → setChoice(key, false)
   *   3. 同一次搜索因重渲染再跑一遍 revealFor(key, 7)
   *
   * 如果第 2 步把 revealRequest 清成 undefined，第 3 步的
   * `prev?.revealRequest === 7` 就是 false，于是**又把用户关掉的掰开** ——
   * 表现是"我明明点了收起，它自己又弹开"。
   *
   * 保留世代号后，第 3 步判定为"这一代已经处理过"，直接返回原状态。
   * 新一代（8）仍能正常展开。
   */
  const generation = revealRequest ?? prev?.revealRequest;
  if (prev && prev.open === open && prev.revealRequest === generation) return state;
  const choices = new Map(state.choices);
  choices.set(key, generation === undefined ? { open } : { open, revealRequest: generation });
  return { ...state, choices };
}

/**
 * 搜索命中要做"展开祖先路径"：显式写一条 open 选择。
 *
 * `revealRequest` 让同一次搜索幂等 —— 重复渲染不会把用户之后的手动关闭
 * 又掰回去。这是 pi-desktop `useAutomaticDisclosure` 里 `revealRequest`
 * 比较的等价物。
 */
export function revealFor(
  state: DisclosureState,
  key: string,
  revealRequest: number,
): DisclosureState {
  const prev = state.choices.get(key);
  if (prev?.revealRequest === revealRequest) return state;
  const choices = new Map(state.choices);
  choices.set(key, { open: true, revealRequest });
  return { ...state, choices };
}

/**
 * 阅读保护的状态迁移：进入/离开某一层。
 *
 * 关键点在**离开**：清掉 reading 标记后，这一层立刻回到自动默认。
 * 如果这里改成"离开时写入 choice"，就又退化成 touched 了。
 */
export function setReading(
  state: DisclosureState,
  key: string,
  reading: boolean,
): DisclosureState {
  const has = state.reading.has(key);
  if (has === reading) return state;
  const next = new Set(state.reading);
  if (reading) next.add(key);
  else next.delete(key);
  return { ...state, reading: next };
}

/** 空状态（每个会话/面板一套）。 */
export function emptyDisclosureState(): DisclosureState {
  return { choices: new Map(), reading: new Set() };
}

/* ═══════════════════════════════════════════════════════════
 * 自动折叠的「最短可读时长」—— 以及与用户操作的竞态
 * ═══════════════════════════════════════════════════════════ */

/**
 * 一轮结束后，过程块至少还要保持展开多久（毫秒）。
 *
 * ## 为什么需要这个
 *
 * 一个只跑了一次快工具的轮次，从"展开"到"收起"可能只隔 300ms。
 * 用户眼睛还没落到那一行，它就没了 —— 看起来像"什么都没发生"。
 *
 * 对齐 Claude Code v2.1.152 的做法（thinking 摘要最短显示 3 秒）。
 * 3 秒是"能扫一眼"的下限，再多就是在拖慢界面。
 */
export const MIN_VISIBLE_MS = 3000;

/**
 * 自动折叠的调度状态。
 *
 * ## 为什么不能只用一个 setTimeout
 *
 * `automaticOpen` 从 true 变 false 时启动 3 秒定时器。但这 3 秒里
 * 用户可能：
 *
 *   1. 点开/收起这一层  → 写了 choice
 *   2. 在内容里选中文字 → reading = true
 *   3. 切到别的会话又切回来 → 组件重挂载，定时器丢失
 *
 * 如果定时器到点就 `setOpen(false)`，会出现第 1 种情况下的
 * **"我明明点开了，2 秒后它自己又收起来"** —— 比不做延迟更糟。
 *
 * 所以定时器到点后不能直接折叠，必须**再问一次**"现在还能折吗"。
 * 这个"再问一次"就是纯函数 `shouldCollapseNow`，而不是散在
 * useEffect 里的 if。
 */
export type AutoCollapsePending = {
  /** 这一层正在等待自动折叠。 */
  pending: boolean;
  /** 等待从什么时候开始（Date.now()）。 */
  since: number;
};

export function beginAutoCollapse(now: number): AutoCollapsePending {
  return { pending: true, since: now };
}

export function clearAutoCollapse(): AutoCollapsePending {
  return { pending: false, since: 0 };
}

export type CollapseVerdict = {
  collapse: boolean;
  /**
   * 不折的原因类别。
   *
   * ## 为什么不用字符串给人看
   *
   * 调用方需要**按类别**决定下一步：`reading` 这类会自己消失，
   * 应当重新排期再问一次；`choice` 这类不会消失，就该彻底作罢。
   *
   * 如果只返回一句中文给人看，调用方就只能 `reason.includes("正在阅读")`
   * —— 文案改一个字，行为就静默失效。这个坑在别处踩过。
   */
  reason: "none" | "no-pending" | "choice" | "reading" | "too-early" | "ok";
  /** 便于日志/调试可读描述。 */
  detail: string;
};

/**
 * 定时器到点后，**是否真的执行折叠**。
 *
 * 这是整个竞态的核心决策，四条拒绝理由，每条都对应一种真实的
 * "折叠了会让人恼火"的场景：
 *
 * 1. **没有待折叠任务** (`no-pending`) —— 期间已经被手动处理过。
 * 2. **用户已经表过态** (`choice`) —— 他点过了。显式选择 > 自动默认，
 *    这是整个 `disclosure-choice` 模型的硬约束，延迟折叠不能例外。
 * 3. **用户正在读** (`reading`) —— 焦点/选区在层内。折叠会把正在读的
 *    内容抽走。这个状态**会自己消失**，所以调用方应重新排期。
 * 4. **还没到 3 秒** (`too-early`) —— 定时器被提前触发（重挂载等）。
 *
 * 只要有一条成立就**保持展开**。注意"保持展开"不是"永久展开"：
 * 手动选择的层由 choice 决定，阅读保护会随离开消失，
 * 未到时限的会重新排一次定时器。
 *
 * @param now 当前时间（显式传入，便于测试不依赖真实时钟）
 */
export function shouldCollapseNow(
  args: {
    pending: AutoCollapsePending;
    /** 这一层是否有用户显式选择（有则绝不自动改变）。 */
    hasChoice: boolean;
    /** 用户是否正在读这一层。 */
    reading: boolean;
    now: number;
    /** 最短可见时长，默认 MIN_VISIBLE_MS。 */
    minVisibleMs?: number;
  },
): CollapseVerdict {
  const { pending, hasChoice, reading, now } = args;
  const min = args.minVisibleMs ?? MIN_VISIBLE_MS;

  if (!pending.pending) return { collapse: false, reason: "no-pending", detail: "无待折叠任务" };
  if (hasChoice) return { collapse: false, reason: "choice", detail: "用户已表态" };
  if (reading) return { collapse: false, reason: "reading", detail: "用户正在阅读" };

  const elapsed = now - pending.since;
  /**
   * `elapsed < 0` 也不折。
   *
   * 看着像不可能发生，但 `since` 来自 Date.now()，而系统时钟可能被
   * NTP 往回校。回拨后 elapsed 为负，若不拦住，`elapsed >= min` 为假
   * 会"保持展开"—— 方向是对的；但如果哪天判据改成 `<=`，负值就会
   * 被判成"已经等够了"。显式说明意图，避免以后有人改反。
   */
  if (elapsed < min) {
    return {
      collapse: false,
      reason: "too-early",
      detail: `未到最短可见时长（${elapsed}ms < ${min}ms）`,
    };
  }

  return { collapse: true, reason: "ok", detail: "可以折叠" };
}

/**
 * 用户手动操作时，**取消**待办的自动折叠。
 *
 * 为什么要显式取消、而不是靠 `hasChoice` 兜住：`hasChoice` 能挡住折叠，
 * 但定时器还在；等用户又把这一层点回"展开"时，choice 记录的是 open=true
 * —— 此时旧的定时器到点，`hasChoice` 仍然为 true 所以不会折，
 * 属于侥幸而不是设计。显式取消让"一次操作只影响它该影响的那一次折叠"。
 */
export function cancelAutoCollapse(pending: AutoCollapsePending): AutoCollapsePending {
  if (!pending.pending) return pending;
  return clearAutoCollapse();
}

/**
 * 折叠摘要的行数上限。
 *
 * Claude Code 折叠思考时只留约 10 行，避免一段推理把过程块撑满。
 * Cortex 之前折叠态只有标题预览，展开后却把全文塞进 `.process-body`
 * （CSS 用 max-height 滚动，数据没截，但视觉上仍是一整段）。
 * 这里的上限只约束**折叠摘要的渲染**，不改存储的原文。
 */
export const COLLAPSED_SUMMARY_LINES = 10;

export type CollapsedSummary = {
  /** 渲染进折叠摘要的文本。不超过 limit 行。 */
  text: string;
  /** 原文总行数（空行也算，用户看到的"还有 N 行"要对得上）。 */
  total: number;
  /** 被摘要藏起来的行数。0 表示不用再展开。 */
  hidden: number;
  truncated: boolean;
};

/**
 * 把推理全文收成折叠摘要。
 *
 * 只切渲染，不切数据：返回的 `text` 是原文前 N 行的拼接，
 * 调用方仍持有完整 `text`，展开时必须用原文而不是这份摘要。
 *
 * 空行保留。推理里的空行是分段，掐掉会让前 10 行看起来比实际密。
 */
export function collapsedSummary(text: string, limit = COLLAPSED_SUMMARY_LINES): CollapsedSummary {
  const lines = text.split("\n");
  const total = lines.length;
  const cap = Math.max(1, limit);
  if (total <= cap) {
    return { text, total, hidden: 0, truncated: false };
  }
  return {
    text: lines.slice(0, cap).join("\n"),
    total,
    hidden: total - cap,
    truncated: true,
  };
}
