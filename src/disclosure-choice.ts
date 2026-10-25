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
