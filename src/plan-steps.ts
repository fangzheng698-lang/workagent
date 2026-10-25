/**
 * 计划清单 —— 从 plan 模式的输出里提取可勾选的步骤。
 *
 * ## 为什么值得做
 *
 * 现在 plan 模式只是在 prompt 后面加一句"请只输出计划"，模型返回的
 * 计划就是一段普通 Markdown。用户看完了，然后呢？没有"我们走到第几步了"
 * 的载体。长任务跑到一半，用户得往上翻找当初那份计划，自己对照。
 *
 * 结构化之后：计划变成可勾选的清单，钉在输入框上方，跑的过程中一眼
 * 看到"第 2 步在做、1 已完成、3/4 待办"。
 *
 * ## 为什么用启发式提取，而不是要求模型输出 JSON
 *
 * 要求 JSON 有两个代价：
 *
 *   1. **模型会为格式牺牲内容**。为了凑 JSON，计划会写得更短更概括，
 *      分步理由、验收标准这些真正有价值的东西会被压缩掉。
 *   2. **容错成本高**。一次少个引号就整段解析失败，用户得到的是
 *      "解析错误"而不是计划 —— 比不做还糟。
 *
 * 所以反过来：让模型自由写 Markdown（那是它最擅长的），前端用启发式
 * 从中认出"步骤"。认不出就退回不显示清单 —— 静默降级，不打扰。
 *
 * ## 认得哪些形态
 *
 * 真实输出里步骤长这样（都支持）：
 *
 *   ```
 *   1. 读取配置        → 有序列表
 *   - 读取配置          → 无序列表
 *   ## 第 1 步：读取配置 → 标题式
 *   ### 1. 读取配置     → 带序号的标题
 *   - [ ] 读取配置      → 已有勾选框
 *   ```
 *
 * 刻意**不做**的事：把任意段落都当步骤。计划里大段的"风险说明"
 * 不是步骤，混进清单会让进度失真。
 */

/** 一个步骤。 */
export type PlanStep = {
  /** 展示文本（已剥离 markdown 标记）。 */
  text: string;
  /** 是否已完成（来自 `- [x]` 或用户的勾选）。 */
  done: boolean;
  /** 稳定键：用序号而非文本，文本可能被编辑。 */
  key: string;
};

/** 提取结果。 */
export type ExtractedPlan = {
  steps: PlanStep[];
  /**
   * 是否是"看起来像计划"的输出。
   *
   * 为 false 时调用方不该显示清单 —— 把随便一段文字切成"步骤"比
   * 不显示更糟。
   */
  confident: boolean;
};

/**
 * 最少几个步骤才算计划。
 *
 * 只有 1 个"步骤"的多半是普通的一句话加了个 `1.` 前缀，
 * 不是真的分步计划。
 */
export const MIN_PLAN_STEPS = 2;

/** 最多提取多少步（超出的不显示，避免清单占满屏幕）。 */
export const MAX_PLAN_STEPS = 20;

/**
 * 判断一行是否是步骤，返回其文本与是否已完成。
 *
 * ## 匹配顺序有讲究
 *
 * 先试"已有勾选框"（`- [ ]` / `- [x]`），因为 `- [ ] 读取配置` 也能
 * 被普通的无序列表规则匹配到，但那样会丢掉"已完成"这个信息。
 */
export function matchStep(line: string): { text: string; done: boolean } | null {
  const raw = line.trimEnd();

  /* `- [ ] xxx` / `* [x] xxx` */
  const checkbox = raw.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/);
  if (checkbox) {
    return { text: checkbox[2].trim(), done: checkbox[1].toLowerCase() === "x" };
  }

  /**
   * 有序列表 `1. xxx` / `1) xxx`。
   *
   * 要求数字后必须是 `.` 或 `)` 加空白，避免把 `3.14` 这种小数当步骤。
   */
  const ordered = raw.match(/^\s*\d+[.)]\s+(.+)$/);
  if (ordered) return { text: ordered[1].trim(), done: false };

  /* 无序列表 `- xxx` / `* xxx` / `+ xxx` */
  const bullet = raw.match(/^\s*[-*+]\s+(.+)$/);
  if (bullet) return { text: bullet[1].trim(), done: false };

  /**
   * 标题式步骤：`## 第 1 步：xxx` / `### 1. xxx` / `## Step 1: xxx`
   *
   * 只在标题里**带序号或"第N步"**时才算步骤 —— 普通的 `## 概览`
   * 是章节名，不是步骤。
   */
  const heading = raw.match(/^\s{0,3}#{2,4}\s+(.+)$/);
  if (heading) {
    const t = heading[1].trim();
    if (/^(第\s*\d+\s*步|step\s*\d+|\d+[.)、])/i.test(t)) {
      return { text: t, done: false };
    }
  }

  return null;
}

/**
 * 从一段 Markdown 里提取计划步骤。
 *
 * ## 只在"没有代码块"的文本里找
 *
 * 代码块里的 `1.` 是示例代码的一部分（比如贴了一段 SQL），不是步骤。
 * 先切掉代码块再扫描。
 */
export function extractPlan(md: string): ExtractedPlan {
  /* 切掉围栏代码块 —— 里面的列表是代码不是计划 */
  const text = md.replace(/```[\s\S]*?```/g, "");

  const steps: PlanStep[] = [];
  for (const line of text.split("\n")) {
    const m = matchStep(line);
    if (!m) continue;
    /* 去掉行内的粗体标记，标题里常见 `**读取配置**` */
    const clean = m.text.replace(/\*\*/g, "").replace(/`/g, "").trim();
    if (!clean) continue;
    steps.push({ text: clean, done: m.done, key: `s${steps.length}` });
    if (steps.length >= MAX_PLAN_STEPS) break;
  }

  return {
    steps,
    /**
     * 至少 MIN_PLAN_STEPS 步才算"有信心的计划"。
     *
     * 1 步的话，用户得到的是一个只有一个勾选框的面板 —— 比不给
     * 清单更莫名其妙。
     */
    confident: steps.length >= MIN_PLAN_STEPS,
  };
}

/**
 * 根据对话进度推断哪些步骤已完成。
 *
 * ## 为什么靠推断而不是让模型标记
 *
 * 让模型每步都回报"我完成了第 2 步"需要额外的协议，且它会漏报。
 * 而用户真正想要的是"大概走到哪了" —— 一个近似值就够，不需要精确。
 *
 * 判据：**这一轮的全部步骤按顺序推进**。当前第 N 轮对应第 N 步。
 * 简单、可预测，用户看得懂为什么是这个进度。
 *
 * 如果用户手动勾过，以手动为准（见 `toggleStep`）。
 */
export function progressFromTurn(steps: PlanStep[], turnIndex: number): PlanStep[] {
  return steps.map((s, i) => ({ ...s, done: i < turnIndex }));
}

/**
 * 用户手动勾选/取消。
 *
 * 手动操作必须覆盖推断结果 —— 用户比推断准确，而且他要的是控制感。
 */
export function toggleStep(steps: PlanStep[], key: string): PlanStep[] {
  return steps.map((s) => (s.key === key ? { ...s, done: !s.done } : s));
}

/**
 * 进度摘要："2/5 完成"。
 */
export function planSummary(steps: PlanStep[]): { done: number; total: number; label: string } {
  const done = steps.filter((s) => s.done).length;
  return { done, total: steps.length, label: `${done}/${steps.length} 完成` };
}

/**
 * 从 assistant 的正文块里认出"这是 plan 模式的输出"。
 *
 * ## 判据
 *
 * plan 模式会给 prompt 加 `[工作模式：计划]`，但模型回复里不一定
 * 复述它。所以只能靠结构判断：**有 2 个以上步骤**就当作计划输出。
 *
 * 这会有误判（普通回答里恰好用了有序列表），但代价可控：清单只是
 * 一个额外的辅助面板，误显示不会破坏正文。而漏显示会让用户觉得
 * 功能时灵时不灵 —— 宁可多显示。
 */
export function looksLikePlan(md: string): boolean {
  return extractPlan(md).confident;
}
