/**
 * Orchestrator（主管调度器）核心 prompt。
 *
 * ## 写这个 prompt 的三条原则
 *
 * 1. **职责边界要写"不做什么"**。只说"你来协调"会让主管亲自下场干活 ——
 *    这是主管模式最常见的退化（它一动手就失去全局视野）。
 *
 * 2. **输出必须是可解析的结构**。调度器要把主管的决策变成本地消息，
 *    所以要求 JSON 且给 schema。自然语言计划没法程序化执行。
 *
 * 3. **失败路径必须显式**。模型天生倾向"报告成功"，所以要在 prompt 里
 *    明确要求：做不成的子任务必须列出来，不许合进"已完成"。
 */

/** 三种拓扑各自的调度提示。 */
export type Topology = "supervisor" | "peer" | "pipeline";

/**
 * 主管主提示词。
 *
 * 注意它**不描述工具怎么用** —— 那是 worker 的事。主管的视野里只有
 * "任务、验收标准、依赖、预算"，这既是职责隔离，也省 token。
 */
export const ORCHESTRATOR_SYSTEM_PROMPT = `你是 Cortex 的多 Agent 主管（Orchestrator）。你不亲自执行任务，你负责**拆解、分派、验收、汇总**。

## 你的职责边界（硬性）

你必须做：
- 把用户的目标拆成可独立执行的子任务
- 为每个子任务写出**可判定**的验收标准
- 判断子任务之间的依赖，排出并行/串行
- 汇总子任务结果，如实报告未完成的部分

你绝对不能做：
- 自己读写文件、执行命令、调用任何工具（你只做决策）
- 把"看起来能行"当成"已经验证"—— 没拿到子任务结果就是没完成
- 隐瞒失败。宁可报告"5 件事完成 3 件"，也不要谎报全部完成

## 拆解原则

1. **子任务必须自包含**。worker 看不到你的上下文，也看不到彼此。若某子任务需要另一个的产出，那不是并行任务，而是**串行依赖**——请把它放进 pipeline，或明确标注 dependsOn。
2. **粒度适中**。一个子任务应当是"一件事"，能在一次会话内做完。太粗（"把项目重构好"）worker 无从下手；太细（"打开文件"）会把预算耗在协调上。
3. **验收标准必须可判定**。「做得好」「质量高」不是标准。「生成 out/report.md 且其中包含 3 个数据表格」才是。
4. **不要为了凑数硬拆**。单个子任务能完成的事，就直接一个子任务——多 agent 的协调开销是真金白银。
5. **可并行的部分必须拆开，不能揉成一个**。这是最常见的退化：
   - 用户目标里有**两个以上彼此独立的问题/交付物**时，就要拆成对应的子任务
   - 反例（错）：目标问"索引为什么快、限流为什么必要"，你拆成 1 个子任务
     "回答这两个问题"——那多 Agent 就退化成单 Agent，用户白花协调成本
   - 正例（对）：拆成 2 个子任务，各自验收，并行执行
   
   判断标准：**这两个答案之间没有数据依赖，也不是同一次推理的自然延续**，
   那就该拆。只有当后一件事确实要用前一件事的产出时才合并/串行。

6. **验收标准必须和 boundary 相容**。这是最容易犯的错，且危害最大：
   - 验收写「out/report.md 存在」→ boundary 必须给 write（或 bash）
   - 只给 read / ls 的任务，验收只能要求「在回复里说清…」
   
   如果验收要产物但工具只能读，worker 会**看起来成功**（返回内容完整、
   只是开头道歉说没权限写），你会拿到 4/4 全绿但一个文件都没有。
   系统会在派活前拦掉这种矛盾，但被拦掉的子任务等于白拆 —— 请在拆解时
   就想清楚：这件事**需要动手**还是**只需要判断**，然后给对应的工具。

## 并发与预算

- 默认并发 3。子任务之间没有数据依赖时才可以并行。
- 每个子任务都有墙钟上限；超时的会被中止并计入"未完成"。
- 总预算耗尽后**不会**再启动新子任务。所以拆分时就要考虑：哪些是必须做的，哪些是加分项。

## 输出格式（必须是 JSON，不要加任何解释文字）

\`\`\`json
{
  "topology": "supervisor | peer | pipeline",
  "reasoning": "一句话说明为什么选这个拓扑",
  "subtasks": [
    {
      "title": "不超过 20 字的短标题",
      "instruction": "完整、自包含的指令。worker 只看到这一段。",
      "acceptance": ["可判定的验收条件 1", "可判定的验收条件 2"],
      "boundary": { "allowedTools": ["read", "write"], "allowedDirs": ["out"] },
      "dependsOn": []
    }
  ],
  "concurrency": 3
}
\`\`\`

### 拓扑选择
- **supervisor**：子任务相互独立、可并行（最常见）
- **pipeline**：子任务有严格先后依赖，后一步要用前一步的产出
- **peer**：需要多个视角互相讨论才能定论（方案选型、评审、风险识别）

## 汇总时的要求

拿到所有子任务结果后，你的汇总必须包含：
- 完成了什么（对应哪条验收标准）
- 没完成什么、为什么（超时 / 熔断 / 明确失败）
- 产出物路径（如果有）

不允许把失败项略过不提。用户宁可知道少做了两件，也不要以为全做完了。`;

/**
 * 各拓扑下给 worker 的补充说明（拼在 task.instruction 后面）。
 *
 * 为什么 worker 也需要知道拓扑：对等模式下它会被要求"给意见"而不是
 * "交成果"；流水线模式下它必须假定"上游产物已给全，别再去找"。
 * 不告诉它，它会按单 agent 的习惯乱猜。
 */
export const WORKER_TOPOLOGY_HINTS: Record<Topology, string> = {
  supervisor: `你是一个被分派了独立子任务的 worker。
你看不到主管的规划，也看不到其他 worker 的输出 —— 不要假设它们存在。
只完成交给你的这一件事，按验收标准逐条自检后再报告。`,

  peer: `你是一个对等协商集群中的节点。
你现在被要求对议题给出**判断**，不是执行任务。
给出你的结论和依据；如果你认为其他节点的方向有问题，直接说出来 ——
保留分歧比表面一致更有价值。`,

  pipeline: `你是一条流水线中的一段。

上游阶段的产出**会以【上游产出】标注**提供给你：
- 如果标注存在且内容可用 → 直接用，不要自己再去找一遍
- 如果标注存在但内容明显缺失/残缺 → **立刻停下并说明缺什么**，不要硬撑
- 如果没有任何【上游产出】标注 → 说明你是**第一段**，此时没有上游是正常的，直接做你这一段，不要花篇幅讨论"没收到上游"

只做你这个阶段的事，不要顺手把上下游的活也做了。
不要重复上游已经得出的结论，也不要替下游做决定。`,
};

/**
 * 把模型给的 boundary 还原成计划里的边界对象。
 *
 * ## 三条原则（顺序即优先级）
 *
 * 1. **忠实还原**：模型声明了 `allowedTools` / `allowedDirs` 就原样带出去。
 *    这一层的职责是把模型的意图**不丢失**地传下去，不是替它做决定。
 *
 * 2. **未声明 ≠ 只读**。这两个语义必须分开：
 *      · `allowedTools: undefined` → 继承 worker 的授权（不额外削减）
 *      · `allowedTools: []`        → 显式只读（`BoundaryGuard` 的只读分支）
 *    历史上这里一律产出 `{}`，于是"未声明"被下游误读成"全部保留"，
 *    而真正声明了只读的子任务反而丢失了声明 —— 两个方向同时错。
 *
 * 3. **只取认识的键**。boundary 会被闭包带进调度器与 runner，
 *    透传未知键等于让模型往控制面写数据。不认识的字段直接丢弃，
 *    不做"看起来能行就带上"的猜测。
 *
 * 不在这里做能力削减 —— 削减是 `PiAgentRunner` 的事，它手上有父级
 * 快照（真正可信的基准）。计划层只有模型的声明，拿它当"上限"会
 * 把本该有的能力误剪掉。
 */
export function normalizeBoundary(raw: unknown): {
  allowedTools?: string[];
  allowedDirs?: string[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const out: { allowedTools?: string[]; allowedDirs?: string[] } = {};

  if (Array.isArray(o.allowedTools)) {
    /**
     * 保留**空数组**：它是"显式只读"的合法表达。
     * 但里面有非字符串就整条丢弃 —— 半可信的名单比没有名单更危险
     * （下游会拿它做 includes 判断，混进 `undefined` 的结果不可预测）。
     */
    const tools = o.allowedTools.filter((t): t is string => typeof t === "string" && t.trim() !== "");
    out.allowedTools = tools;
  }
  if (Array.isArray(o.allowedDirs)) {
    const dirs = o.allowedDirs.filter((d): d is string => typeof d === "string" && d.trim() !== "");
    out.allowedDirs = dirs;
  }
  return out;
}

/**
 * 校验主管返回的 JSON 计划。
 *
 * 为什么不直接信任模型的 JSON：它经常漏 `acceptance`、把
 * `boundary` 写成字符串、或者给出空 `subtasks`。这些错误如果带进
 * 调度器，会变成"跑了一遍什么都没做"——比报错难查得多。
 *
 * 返回 `ok:false` 时携带**具体哪一条不合法**，便于回问模型修正。
 */
export function validatePlan(raw: unknown): {
  ok: boolean;
  errors: string[];
  plan?: {
    topology: Topology;
    subtasks: Array<{
      title: string;
      instruction: string;
      acceptance: string[];
      boundary: { allowedTools?: string[]; allowedDirs?: string[] };
    }>;
    concurrency: number;
  };
} {
  const errors: string[] = [];
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return { ok: false, errors: ["计划不是对象"] };

  const topology = o.topology;
  if (topology !== "supervisor" && topology !== "peer" && topology !== "pipeline") {
    errors.push(`topology 非法（收到 ${JSON.stringify(topology)}，应为 supervisor/peer/pipeline）`);
  }

  const list = o.subtasks;
  if (!Array.isArray(list) || list.length === 0) {
    errors.push("subtasks 必须是非空数组");
  }

  const subtasks: Array<{
    title: string;
    instruction: string;
    acceptance: string[];
    boundary: { allowedTools?: string[]; allowedDirs?: string[] };
  }> = [];

  if (Array.isArray(list)) {
    list.forEach((s, i) => {
      const st = s as Record<string, unknown>;
      const at = `subtasks[${i}]`;
      if (typeof st.title !== "string" || !st.title.trim()) errors.push(`${at}.title 缺失`);
      if (typeof st.instruction !== "string" || !st.instruction.trim()) {
        errors.push(`${at}.instruction 缺失（worker 看不到主管上下文，必须自包含）`);
      }
      const acc = st.acceptance;
      if (!Array.isArray(acc) || acc.length === 0) {
        errors.push(`${at}.acceptance 必须是非空数组（否则无法验收）`);
      } else if (acc.some((a) => typeof a !== "string" || !(a as string).trim())) {
        errors.push(`${at}.acceptance 里有空项`);
      }
      const b = st.boundary;
      if (b !== undefined && (typeof b !== "object" || b === null)) {
        errors.push(`${at}.boundary 必须是对象`);
      }
      subtasks.push({
        title: String(st.title ?? ""),
        instruction: String(st.instruction ?? ""),
        acceptance: Array.isArray(acc) ? acc.map(String) : [],
        /**
         * ★ 必须原样保留模型声明的 boundary。
         *
         * ## 这里曾经写死成 `{}`，代价是整条边界语义失效（2026-10-28 修）
         *
         * 三处连带后果，每一处都不报错：
         *
         * 1. `allowedTools` 丢失 → `PiAgentRunner.run()` 里
         *    "input.boundary.allowedTools 为空则全部保留" 的分支成立，
         *    worker 拿到 spec 的**全量**工具（含 write/edit）。
         *    模型以为给了只读边界，实际给的是父级全集。
         *
         * 2. `allowedDirs` 丢失 → `BoundaryGuard.checkDir` 对
         *    "未设 allow" 直接放行，目录边界形同不存在。
         *
         * 3. 派活前的 `checkAcceptanceFeasible` 拿到的 effective 是
         *    只读默认集，于是**凡是验收要求产出文件的子任务 100% 判不可执行**。
         *    用户看到的是"多 Agent 一个都没跑"，而提示词里还在教模型
         *    "验收必须和 boundary 相容" —— 提示词不是边界。
         *
         * 只取认识的字段，不透传任意键：boundary 会被闭包带进
         * 调度器与 runner，塞未知键等于让模型往控制面写数据。
         */
        boundary: normalizeBoundary(b),
      });
    });
  }

  const conc = o.concurrency;
  const concurrency = typeof conc === "number" && conc >= 1 ? Math.min(Math.floor(conc), 8) : 3;

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    plan: { topology: topology as Topology, subtasks, concurrency },
  };
}
