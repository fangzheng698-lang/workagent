/**
 * 执行形态判定 —— **先决定要不要拆，再决定怎么拆**。
 *
 * ## 为什么这个模块必须是独立的、且排在拆分之前
 *
 * 本仓库此前的默认方向是"能拆就拆"：`ORCHESTRATOR_SYSTEM_PROMPT` 里写着
 * "可并行的部分必须拆开"，`looksUnderSplit()` 会在目标含 (1)(2) 而只拆
 * 1 个子任务时**强制打回**。两条合起来等于：只要用户列举了两件事，
 * 系统就一定要 spawn 多个 worker。
 *
 * 但官方材料把这条定成反模式。Anthropic
 * 《Building multi-agent systems: when and how to use them》原文：
 *
 *   "we've identified three situations where multiple agents consistently
 *    outperform a single agent: when context pollution degrades performance,
 *    when tasks can run in parallel, and when specialization improves tool
 *    selection or task focus. **Outside these situations, the coordination
 *    costs typically exceed the benefits.**"
 *
 *   "Today, multi-agent systems are often applied in situations where a
 *    single agent would perform better."
 *
 *   "At Anthropic, we've seen teams invest months building elaborate
 *    multi-agent architectures only to discover that improved prompting on
 *    a single agent achieved equivalent results."
 *
 *   "In one experiment with agents specialized by software development role
 *    (planner, implementer, tester, reviewer), the subagents spent more
 *    tokens on coordination than on actual work."
 *
 * 代价是量化的：**"multi-agent implementations typically use 3-10x more
 * tokens than single-agent approaches for equivalent tasks"**。
 *
 * Codex 官方 subagents 文档同向：
 *   "Codex doesn't spawn subagents automatically, and it should only use
 *    subagents when you explicitly ask"（默认不自动拆）
 *   "Be more careful with parallel write-heavy workflows, because agents
 *    editing code at once can create conflicts and increase coordination
 *    overhead."
 *   `agents.max_depth` 默认 1 —— "Raising this value can turn broad
 *    delegation instructions into repeated fan-out"。
 *
 * 所以本模块的默认答案是 **single**，升级需要满足可检查的条件。
 *
 * ## 为什么不靠提示词
 *
 * 同一份 prompt 里既有"不要硬拆"又有"必须拆开"，模型只能二选一。
 * 本仓库已有证据：加了"可并行的必须拆开"之后模型**仍然**把两问揉成
 * 一个子任务（见 `looksUnderSplit` 注释）。这正说明这类判断放在
 * 提示词里会漂移 —— 必须做成可断言的函数。
 */

/** 执行形态。顺序即成本顺序（越靠后越贵）。 */
export type ExecutionShape =
  /** 单智能体直接做（绝大多数任务）。 */
  | "single"
  /** 单智能体为主 + 若干只读探子（subagent）。 */
  | "subagent"
  /** 主管 + 多个 worker 并行（multi-agent）。 */
  | "multi-agent"
  /** 对等蜂群协商（默认关闭）。 */
  | "peer";

/**
 * 拓扑 —— 与 `scheduler.ts` / UI 选择器保持一致。
 *
 * ## 为什么 shape 与 topology 必须是两个类型（这次踩过）
 *
 * 第一版把 `forced` 声明成 `ExecutionShape`，而 UI 传进来的是
 * `"supervisor" | "pipeline" | "peer"` —— 后两者里 `supervisor` 和
 * `pipeline` **根本不是 shape 的取值**。类型检查之所以没报，是因为
 * 调用点写了 `as never`，把错误吞掉了。
 *
 * 后果：强制拓扑时 `decideShape` 返回 `shape: "supervisor"`，
 * 前端拿它去和 `"single"` / `"multi-agent"` 比较，永远不等，
 * 于是落进"未知形态"分支 —— 成本提示消失、形态标签不显示。
 * 这是真实链路 E2E 抓到的（`verify-agent-shape-e2e` B 段）。
 *
 * 正确关系：`shape` 回答"要不要拆、拆多重"；`topology` 回答"怎么路由"。
 * 一个 shape 可对应多个 topology（subagent 与 multi-agent 都用 supervisor），
 * 反之不成立 —— 所以必须能翻译回来。
 */
export type Topology = "supervisor" | "peer" | "pipeline";

/** 拓扑 → 形态（强制拓扑时用，保证 UI 能识别）。 */
export function topologyToShape(t: Topology): ExecutionShape {
  switch (t) {
    case "supervisor": return "multi-agent";
    /** 串行流水线仍然是多个执行体，成本口径按 multi-agent 报。 */
    case "pipeline": return "multi-agent";
    case "peer": return "peer";
  }
}

export interface ShapeInput {
  /** 用户目标原文。 */
  goal: string;
  /**
   * 用户是否**显式**要求多智能体（如"用多个 agent 并行"、
   * "每个点派一个 agent"）。显式要求优先于启发式 —— 这是 Codex 的
   * 默认策略（只在用户明确要求时派生）。
   */
  explicitlyRequested?: boolean;
  /** 用户通过拓扑选择器强制指定的**拓扑**（注意不是 shape）。 */
  forced?: Topology | null;
  /**
   * 预估子任务数。undefined 表示还没拆（本函数通常在拆分前调用）。
   * 若调用方已经拆过，传入实际数量用于校验。
   */
  subtaskCount?: number;
}

export interface ShapeDecision {
  shape: ExecutionShape;
  /** 为什么是这个形态（给用户看的短句，也给 trace）。 */
  reason: string;
  /**
   * 若判为 multi-agent，必须能说出**属于哪一类**已证实的收益；
   * 说不出就是不该拆。
   */
  basis?: "context-volume" | "parallel" | "specialization" | "explicit-user";
  /** 预估成本倍数（对照单智能体）。用于 UI 提示"这次要多花几倍"。 */
  costFactor: string;
  /** 被否决的更重形态及原因（让用户知道系统考虑过但没有升）。 */
  rejected?: Array<{ shape: ExecutionShape; why: string }>;
}

/**
 * 官方列出的**问题型拆解边界** —— 命中就不该拆。
 *
 * Anthropic 原文：
 *   "Problematic decomposition boundaries include:
 *    - Sequential phases of the same work. Planning, implementation, and
 *      testing of the same feature share too much context.
 *    - Tightly coupled components. Components requiring constant
 *      back-and-forth belong in the same agent.
 *    - Work requiring shared state. Agents that would need to frequently
 *      synchronize understanding should remain together."
 *
 * 以及按工种拆是明确反模式：
 *   "Dividing by type of work (one agent writes features, another writes
 *    tests, a third reviews code) creates constant coordination overhead.
 *    Each handoff loses context."
 */
const BAD_BOUNDARY_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /(先|然后|接着|之后).{0,20}(计划|设计).{0,20}(实现|编码|开发)/, label: "同一件事的先后阶段（计划→实现）" },
  { re: /(实现|编码|开发).{0,20}(然后|接着|再).{0,20}(测试|验证)/, label: "同一件事的先后阶段（实现→测试）" },
  /**
   * 按工种拆 —— 官方点名的**最差**形态。
   * 用户/模型的表述很杂，所以这里不赌单一句式，而是要求
   * "两个以上不同工种同时出现且带分工语气"，避免误伤
   * 正常描述（如"修 bug 并补测试"）。
   */
  {
    re: /(一个|1个|另一个|另一个|再一个|第三个|有的).{0,14}(写|做|负责|改).{0,14}(功能|实现|代码).{0,40}(测试|评审|review|审查)|(写测试|做测试|评审|review).{0,20}(另一个|再一个|第三个|另派|分给)/i,
    label: "按工种拆（实现/测试/评审）",
  },
  { re: /(重构|改造).{0,15}(整个|全|所有).{0,10}(模块|项目|仓库)/, label: "紧耦合的整体改造" },
  { re: /(统一|一致).{0,10}(接口|协议|数据结构|schema).{0,20}(上下游|两端|前后端)/i, label: "需要共享状态（接口对齐）" },
];

/** 标记"确实是多个独立可并行点"的句式。 */
const INDEPENDENT_MARKERS: Array<{ re: RegExp; label: string }> = [
  { re: /[(（]\s*1\s*[)）][\s\S]*[(（]\s*2\s*[)）]/, label: "编号列举 (1)(2)" },
  { re: /[①②③④⑤][\s\S]*[①②③④⑤]/, label: "圈号列举 ①②" },
  { re: /(分别|各自|逐一|逐个)/, label: "分别/各自" },
  { re: /(每个|每一个).{0,6}(点|项|条|文件|模块).{0,6}(各|都|分别)/, label: "每项分别" },
];

/**
 * 判读"这件事更像需要大量读取、还是需要写"。
 *
 * 依据 Codex 的实操建议：
 *   "As a starting point, use parallel agents for read-heavy tasks such as
 *    exploration, tests, triage, and summarization. Be more careful with
 *    parallel write-heavy workflows"
 *
 * 写密集的并行会制造冲突与协调开销，所以这里不升到 multi-agent，
 * 而是建议串行（pipeline）。
 *
 * ## 但"写"不等于"会冲突"（实测误判，2026-10-28）
 *
 * 第一版只看有没有写动词，于是这个完全合法、且**正是多智能体最佳场景**
 * 的目标被判成"写密集不并行"：
 *
 *   "分别生成 out/redis.md 和 out/mq.md，各至少三段"
 *
 * 而它写的是**两个互不重叠的文件**，根本不存在冲突。误判的代价是
 * "该拆的不拆" —— 用户要两个独立交付物，系统却让他一个 agent 串行写，
 * 与本次改动的初衷（该拆就拆）正好相反。
 *
 * 所以判据要收紧成：**写 + 目标路径可能重叠**才算写密集。
 * 若给出了两个以上互不相同的明确产物路径，各自写各自的文件是安全的。
 */
function looksWriteHeavy(goal: string): boolean {
  /**
   * 写信号必须**真的会落到文件系统**。
   *
   * "汇总/整理/说明"这类**产出在对话里**的动作不算写；
   * 只有明确指向文件落盘或代码变更才算。
   */
  const writeHints = /(修改|重构|写入|改成|修复|补上|删除|迁移|落成文件|保存到|写到|生成)/;
  const readHints = /(查找|搜索|排查|分析|调研|对比|评估|审阅|阅读|整理|汇总|定位|说明)/;
  const w = writeHints.test(goal);
  if (!w) return false;

  /**
   * ★ 冲突判定：列出目标里出现的**产物路径**。
   *
   * 出现 ≥2 个互不相同的文件路径 → 各写各的，不会冲突 → 不算写密集。
   * 这一步是对"分别生成 a.md 和 b.md"这类合法并行场景的放行。
   */
  const paths = extractArtifactPaths(goal);
  const distinct = new Set(paths);
  if (distinct.size >= 2) return false;

  const r = readHints.test(goal);
  /* 同时出现读写时，只有明确是"多个独立文件"才算可并行写。 */
  if (r) return !/(每个|各个|分别).{0,10}(文件|模块|服务)/.test(goal);
  return true;
}

/**
 * 从目标里抽出产物文件路径（只认带已知扩展名的）。
 *
 * 为什么只认扩展名：`out/x` 这种没有扩展名的更像是目录或占位，
 * 拿它判"互不重叠"容易误判（两个目录路径可能指向同一棵树）。
 */
export function extractArtifactPaths(goal: string): string[] {
  const re = /[\w./-]+\.(?:md|txt|json|csv|tsv|html|ya?ml|log|xlsx?|docx?|py|ts|js|go|rs|java|c|cpp)\b/gi;
  return (goal.match(re) ?? []).map((p) => p.replace(/^\.\//, ""));
}

/**
 * 核心判定。
 *
 * ## 决策顺序（顺序即优先级，不可颠倒）
 *
 * 1. **用户强制** —— 显式选了拓扑就照办（但仍在 peer 上加代价提示）
 * 2. **用户显式要求多智能体** —— 这是 Codex 的默认触发条件
 * 3. **命中问题型拆解边界 → 判 single**（最重要的一步：这是"不许拆"的硬闸门）
 * 4. **写密集 → single**（并行写会冲突）
 * 5. **有明确独立标记 + 目标够长 → subagent 或 multi-agent**
 * 6. **都不满足 → single**
 *
 * 第 3 步必须在第 5 步之前：一旦判定"这是同一件事的阶段"，即使目标里
 * 有 (1)(2) 也不拆 —— 那往往是"先说清再做"的叙述结构，不是并行任务。
 */
export function decideShape(input: ShapeInput): ShapeDecision {
  const goal = (input.goal ?? "").trim();
  const rejected: ShapeDecision["rejected"] = [];

  /* ① 用户强制拓扑：照办，但**翻译成 shape** 并带上成本口径。 */
  if (input.forced) {
    const shape = topologyToShape(input.forced);
    if (input.forced === "peer") {
      rejected.push({ shape: "multi-agent", why: "peer 比 multi-agent 更贵且更易活锁，仅在你明确要协商时使用" });
    }
    return {
      shape,
      reason: input.forced === "peer"
        ? "你显式指定了 peer 协商拓扑，按你的选择执行。注意：多轮互评最贵，且实测易出现" +
          "「互相同意但不给结论」的活锁，轮数会被强制封顶（默认 2 轮）。"
        : `你显式指定了 ${input.forced} 拓扑，按你的选择执行`,
      /**
       * 成本口径必须给 —— 第一版这里漏了（虽然写了 shapeCost，
       * 但因为 shape 被塞进非法值，前端整条分支都没走到）。
       */
      costFactor: shapeCost(shape),
      basis: "explicit-user",
      ...(rejected.length ? { rejected } : {}),
    };
  }

  /* ② 用户显式要求多智能体（Codex 的默认触发条件）。 */
  if (input.explicitlyRequested) {
    const n = input.subtaskCount;
    /* 即使显式要求，也拦一下"按工种拆"这种已知最差形态。 */
    const bad = matchBadBoundary(goal);
    if (bad) {
      return {
        shape: "single",
        reason:
          `你要求了多智能体，但目标属于「${bad}」—— 官方实测这类拆法会` +
          `"spent more tokens on coordination than on actual work"。` +
          `建议单智能体完成；如确需并行，请把目标改写成彼此独立的交付物。`,
        costFactor: "1×",
        rejected: [{ shape: "multi-agent", why: `命中问题型拆解边界：${bad}` }],
      };
    }
    return {
      shape: "multi-agent",
      reason: n === undefined
        ? "你显式要求了多智能体协作，按你的选择执行"
        : `你显式要求了多智能体协作（${n} 个子任务）`,
      basis: "explicit-user",
      costFactor: shapeCost("multi-agent"),
    };
  }

  /* ③ 问题型拆解边界 —— 硬闸门，优先级高于一切"看起来能拆"的信号。 */
  const bad = matchBadBoundary(goal);
  if (bad) {
    rejected.push({
      shape: "multi-agent",
      why: `命中问题型拆解边界「${bad}」：子任务之间共享状态/上下文，拆开会"每次交接都丢上下文"`,
    });
    return {
      shape: "single",
      reason:
        `不拆：目标属于「${bad}」。多智能体在"同一件事的先后阶段 / 紧耦合 / 需共享状态"` +
        `上会因交接丢上下文而更差，单智能体 + 清晰工具集更合适。`,
      costFactor: "1×",
      rejected,
    };
  }

  /* ④ 写密集：并行写会冲突（Codex 明确建议对并行写谨慎）。 */
  if (looksWriteHeavy(goal)) {
    rejected.push({
      shape: "multi-agent",
      why: "写密集任务并行会制造文件冲突与协调开销，Codex 官方建议对并行写保持谨慎",
    });
    /**
     * 写密集但确实是多个独立文件时，仍可用 pipeline 串行 ——
     * 但本函数只回答"要不要并行"，串行由调用方决定。
     */
    return {
      shape: "single",
      reason:
        "不并行：该任务以写为主。多个 agent 同时改文件会冲突，" +
        "官方建议「分片读可以，写要串行」。单智能体（或串行流水线）更稳。",
      costFactor: "1×",
      rejected,
    };
  }

  /* ⑤ 有明确独立标记：可能是并行点，但要够"重"才值得拆。 */
  const markers = INDEPENDENT_MARKERS.filter((m) => m.re.test(goal));
  if (markers.length > 0) {
    /**
     * 门槛：目标太短通常是"同一件事的两面"。
     * 这个阈值与 `looksUnderSplit` 的历史判据一致（20 字），
     * 但**用途相反** —— 那边用来说明"该拆"，这里用来限制"别乱拆"。
     */
    if (goal.length < 40) {
      rejected.push({
        shape: "multi-agent",
        why: "目标较短，多个要点很可能是同一件事的不同侧面，拆开收益不抵协调成本",
      });
      return {
        shape: "single",
        reason: "目标较短且未见明显独立的交付物，单智能体完成更省。",
        costFactor: "1×",
        rejected,
      };
    }

    /**
     * 够长 + 有独立标记 → subagent 起步（不是直接 multi-agent）。
     *
     * 为什么默认 subagent 而不是 multi-agent：Anthropic 给的判据是
     * "context isolation is most effective when subtasks generate high
     * context volume (more than 1000 tokens) but most of that information
     * is irrelevant to the main task"。多个"各自要交付文件"的子任务
     * 才需要 multi-agent；只是"要读很多东西"用探子就够了。
     */
    /**
     * 是否要求**多个独立交付物**（而不是"把结论汇总给我"）。
     *
     * ## 两个都必须避免的误判
     *
     * 1. **否定句**："不要改任何文件"里有"文件"，第一版因此把它判成
     *    需要交付物，直接升到 multi-agent —— 恰好把最该用探子的场景
     *    升级成了最贵的形态。
     * 2. **把路径当交付物**：任务里出现 `out/a.md` 是产物路径；
     *    但"汇总成一段结论"不是交付物。
     *
     * 判据改成：必须出现"写/生成"类动词 + 明确的文件扩展名，
     * 且该动词前面没有否定词。
     */
    const NEG = /(不要|不用|无需|不必|别)\s*(改|写|生成|创建|保存|落)/;
    const hasArtifactPath = /\.(md|txt|json|csv|tsv|html|ya?ml|log|xlsx?|docx?)\b/i.test(goal);
    const wantsWrite = /(生成|写到|写入|落成|保存到|产出)/.test(goal) && !NEG.test(goal);
    const needsDeliverables = hasArtifactPath && wantsWrite;

    if (!needsDeliverables) {
      rejected.push({
        shape: "multi-agent",
        why: "没有多个独立交付物，只是信息量大 → 探子级的 subagent 足够，不必上主管+worker",
      });
      return {
        shape: "subagent",
        reason:
          `目标包含 ${markers.map((m) => m.label).join("、")}，但产出是汇总结论而非多个独立交付物。` +
          `用只读探子并行收集、主智能体汇总即可，不必拆成多个 worker。`,
        basis: "parallel",
        costFactor: shapeCost("subagent"),
        rejected,
      };
    }

    return {
      shape: "multi-agent",
      reason:
        `目标包含 ${markers.map((m) => m.label).join("、")}，且各自要求独立交付物 —— ` +
        `满足"子任务可独立验收 + 产出量大"两个条件，值得用 worker 并行。`,
      basis: "parallel",
      costFactor: shapeCost("multi-agent"),
      rejected,
    };
  }

  /* ⑥ 默认：单智能体。 */
  rejected.push({
    shape: "multi-agent",
    why: "未见可独立验收的子任务，也未命中三类已证实的收益（上下文隔离/并行/专业化）",
  });
  return {
    shape: "single",
    reason:
      "用单智能体直接完成：没有并行机会，也没有大量「与主任务无关」的噪声需要隔离。" +
      "官方数据是多智能体要多花 3–10 倍 token，这类任务拆开纯亏。",
    costFactor: "1×",
    rejected,
  };
}

function matchBadBoundary(goal: string): string | null {
  for (const p of BAD_BOUNDARY_PATTERNS) {
    if (p.re.test(goal)) return p.label;
  }
  return null;
}

/** 成本倍数（对照单智能体）。取 Anthropic 公布的 3–10x 区间口径。 */
export function shapeCost(shape: ExecutionShape): string {
  switch (shape) {
    case "single": return "1×";
    case "subagent": return "1.5–3×";
    case "multi-agent": return "3–10×";
    case "peer": return "≥10×（多轮协商）";
  }
}

/**
 * 把形态映射到拓扑。
 *
 * 注意 `single` **没有**对应的拓扑 —— 它意味着"不要进多智能体入口"，
 * 由调用方走普通对话。返回 null 是明确的信号，不是缺失值。
 */
export function shapeToTopology(shape: ExecutionShape): "supervisor" | "peer" | "pipeline" | null {
  switch (shape) {
    case "single": return null;
    case "subagent": return "supervisor";
    case "multi-agent": return "supervisor";
    case "peer": return "peer";
  }
}
