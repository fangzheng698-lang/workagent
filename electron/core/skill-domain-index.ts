/**
 * 技能域默认索引 —— 人工维护的「技能名 → 域」映射。
 *
 * ## 为什么是静态索引，而不是 frontmatter 标签
 *
 * 设计上 frontmatter `domain:` 优先（技能自己声明最权威），但现实中：
 *   · 65 个技能里大部分来自外部仓库（`~/.agents/skills`），
 *     改了下次拉新就被覆盖；
 *   · 那些目录属于别的工具，我们不该往里写东西。
 *
 * 所以默认索引放在**我们自己的代码里**，作为"出厂分类"，
 * 用户可在设置页覆盖（`Settings.skillDomainIndex`）。
 * 合并顺序：用户覆盖 > 本索引 > general。
 *
 * ## 为什么 general 几乎为空
 *
 * `general` 是"恒保留"的逃生舱，不是垃圾桶。把它当默认值会立刻失效：
 * 所有技能都进 general 就等于没有过滤（这正是实测 88% 噪音的成因）。
 * 所以这里**显式给每个技能分类**；真不确定的才落 general。
 *
 * 新增技能不在本表里 → 落 general → 仍然可见。这是刻意的保守：
 * 宁可多看见一个，不要因为漏登记而让技能神秘消失。
 */

/** 技能名 → 域。顺序无关；未列出的按 general 处理。 */
export const DEFAULT_SKILL_DOMAIN_INDEX: Readonly<Record<string, string>> = {
  /* ── 编码 / 工程 ── */
  "release-skills": "coding",
  "tool-capability-mismatch-diagnosis": "coding",
  /**
   * superpowers 系列：通用软件开发方法论（TDD、系统化调试、代码评审、
   * worktree、计划写作）。它们**是编码域的核心成员**，不是通用技能 ——
   * 之前未登记导致整批落入 general 恒保留，渗透/投标智能体也被迫
   * 每轮读 20 条开发流程。
   *
   * 键用目录名（`superpowers/<name>` 的末段），与 resolveSkillDomain
   * 的目录名回查对应 —— 这批技能的 frontmatter name 与目录名一致。
   */
  "brainstorming": "coding",
  "dispatching-parallel-agents": "coding",
  "executing-plans": "coding",
  "finishing-a-development-branch": "coding",
  "receiving-code-review": "coding",
  "requesting-code-review": "coding",
  "subagent-driven-development": "coding",
  "systematic-debugging": "coding",
  "test-driven-development": "coding",
  "using-git-worktrees": "coding",
  "using-superpowers": "coding",
  "verification-before-completion": "coding",
  "writing-plans": "coding",
  "writing-skills": "coding",
  /**
   * mattpocock/skills 的摘录（2026-11-13）。frontmatter 已标 domain: coding，
   * 这里再登记一层：标签被剥掉或旧副本没标签时，也不能掉进 general。
   * grill-me 是用户显式调用，仍归编码域，不给投标专家看。
   */
  "diagnosing-bugs": "coding",
  "tdd": "coding",
  "grilling": "coding",
  "grill-me": "coding",

  /* ── 文档 / 办公（Anthropic 官方四件套，2026-11-01 引入）──
   * pptx/docx/xlsx/pdf 名字直接命中 DOMAIN_KEYWORDS 的 office 域，
   * 这里显式登记只是防未来关键词改动导致误过滤。 */
  "pptx": "office",
  "docx": "office",
  "xlsx": "office",

  /* ── 投标 / 方案 ── */
  "bid-writing": "bid",
  "smart-agent-tech-selection": "bid",
  "prd-writing": "bid",
  /**
   * qclaw 移植的三件套（2026-10-31）：方案/投标专家的核心方法论。
   * cybersecurity-solution 自带 frontmatter（qclaw 侧就有），
   * bid-writing-expertise / bid-assembly 移植时补的 frontmatter。
   */
  "cybersecurity-solution": "bid",
  "bid-writing-expertise": "bid",
  "bid-assembly": "bid",

  /* ── 文档办公 ── */
  "office-docx": "office",
  "office-xlsx": "office",
  "office-pptx": "office",
  "pdf": "office",
  "pandoc": "office",

  /* ── 内容创作（图像 / 文章 / 社媒） ── */
  "baoyu-article-illustrator": "content",
  "baoyu-comic": "content",
  "baoyu-compress-image": "content",
  "baoyu-cover-image": "content",
  "baoyu-danger-gemini-web": "content",
  "baoyu-danger-x-to-markdown": "content",
  "baoyu-image-gen": "content",
  "baoyu-infographic": "content",
  "baoyu-post-to-wechat": "content",
  "baoyu-post-to-x": "content",
  "baoyu-slide-deck": "content",
  "baoyu-url-to-markdown": "content",
  "baoyu-xhs-images": "content",
  "copywriting": "content",
  "copy-editing": "content",
  "social-content": "content",

  /* ── 增长 / 营销 / 实验 ── */
  "ab-test-setup": "growth",
  "analytics-tracking": "growth",
  "competitor-alternatives": "growth",
  "email-sequence": "growth",
  "form-cro": "growth",
  "free-tool-strategy": "growth",
  "launch-strategy": "growth",
  "marketing-ideas": "growth",
  "marketing-psychology": "growth",
  "onboarding-cro": "growth",
  "page-cro": "growth",
  "paid-ads": "growth",
  "paywall-upgrade-cro": "growth",
  "popup-cro": "growth",
  "pricing-strategy": "growth",
  "programmatic-seo": "growth",
  "referral-program": "growth",
  "schema-markup": "growth",
  "seo-audit": "growth",
  "signup-flow-cro": "growth",

  /* ── 数据分析 ── */
  "sql-analysis": "data",
  "spreadsheet-analysis": "data",

  /* ── IM 与协作平台（换平台即不可用，故按平台归域） ── */
  "dingtalk-aicard": "im",
  "dingtalk-aisearch": "im",
  "dingtalk-aitable": "im",
  "dingtalk-calendar": "im",
  "dingtalk-chat": "im",
  "dingtalk-contact": "im",
  "dingtalk-doc": "im",
  "dingtalk-drive": "im",
  "dingtalk-event": "im",
  "dingtalk-mail": "im",
  "dingtalk-minutes": "im",
  "dingtalk-misc": "im",
  "dingtalk-shared": "im",
  "dingtalk-tag": "im",
  "dingtalk-todo": "im",
  "dingtalk-wiki": "im",
  "wecomcli-contact": "im",
  "wecomcli-doc": "im",
  "wecomcli-meeting": "im",
  "wecomcli-msg": "im",
  "wecomcli-schedule": "im",
  "wecomcli-sheet": "im",
  "wecomcli-smartpage": "im",
  "wecomcli-smartsheet": "im",
  "wecomcli-todo": "im",
};

/**
 * 合并出厂索引与用户覆盖。
 *
 * 为什么用户覆盖要排在后面（后者赢）：出厂索引会随版本演进
 * （新技能的默认分类、分类修正），若用户的手工修正被版本覆盖，
 * 用户会看到"我明明改过，升级又变回去了" —— 这正是最难信任的体验。
 */
export function mergeSkillDomainIndex(userOverride?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_SKILL_DOMAIN_INDEX };
  if (!userOverride || typeof userOverride !== "object") return out;
  for (const [k, v] of Object.entries(userOverride)) {
    if (typeof k !== "string" || !k.trim()) continue;
    if (typeof v !== "string" || !v.trim()) continue;
    out[k.trim()] = v.trim().toLowerCase();
  }
  return out;
}
