/**
 * 记忆分域 —— 把项目事实按智能体域隔离，人的偏好保持全局。
 *
 * ## 为什么必须分域（实测证据，2026-10-25）
 *
 * 现状：`<workspace>/<tenant>/memory/MEMORY.md` 是**唯一一份**，所有智能体共用。
 * 具体后果，不是"稍微乱一点"：
 *
 *   · 渗透的扫描结论、投标的项目事实、编码的构建命令混在同一份文件里；
 *   · 上一轮刚做的"精进去重"会把**互不相关的事实判为冗余** —— 因为
 *     对某个域来说是重复的，对另一个域是全新的，合并只会在其中一边出错；
 *   · 域间串味：投标智能体读到渗透的资产清单，可能拿去当方案素材。
 *
 * ## 为什么 USER.md 反而必须全局（这是最容易做错的地方）
 *
 * 用户偏好（"简体中文、结论先行、不凭记忆回答"）是**人的属性**，
 * 换到渗透、CTF、投标完全一样。按域复制一份的后果：
 *   1. 用户要在每个智能体里重新说一遍；
 *   2. 三份副本各自演化，很快互相矛盾（一份说结论先行，另一份忘了）；
 *   3. 改一处不同步，模型行为随"用户在哪个域说话"随机漂移。
 *
 * 判据只有一条：**换个域还用不用得上**。用得上 → 全局；只在某域成立 → 分域。
 *
 * ## 迁移安全（本模块存在的另一半理由）
 *
 * 已有 MEMORY.md 里是真攒下来的事实，直接改路径等于把它们变成"孤儿"
 * （还在磁盘上，但没人读）。所以：
 *   · 迁移只**复制**，绝不删原文件（原文件留作 `MEMORY.legacy.md` 备份）；
 *   · 迁移前落一份 plan，可审阅；
 *   · 目标文件已存在时**不覆盖**（宁可两边都有，也不静默丢一边）。
 */

import * as path from "node:path";

/** 一条记忆事实的分类结果。 */
export interface ClassifiedFact {
  text: string;
  /** 命中的关键词类别，用于人工审阅；空 = 无法判定。 */
  matched: string[];
  domain: string;
}

/**
 * 域判定用的**强特征词**。
 *
 * 只收"出现即几乎可以确定属于该域"的词。刻意不收泛词
 * （如 "文件" "配置" "命令"）—— 它们在任何域都出现，收进来只会把
 * 分类变成噪音。判不出来就落 general（保守：宁可共享，不要错放）。
 */
const DOMAIN_SIGNALS: ReadonlyArray<{ domain: string; words: string[] }> = [
  {
    domain: "pentest",
    words: ["渗透", "扫描", "nmap", "burp", "sqlmap", "漏洞", "nuclei", "xss", "sqli", "靶场", "资产", "CVE-", "红队", "提权"],
  },
  {
    domain: "ctf",
    words: ["CTF", "ctf", "pwn", "reverse", "misc", "flag{", "夺旗", "crypto 题", "逆向"],
  },
  {
    domain: "bid",
    words: ["投标", "标书", "招标", "评标", "方案书", "技术方案", "商务", "报价单", "资质"],
  },
  {
    domain: "office",
    words: ["docx", "xlsx", "pptx", "pandoc", "reference.docx", "LibreOffice", "页码", "页脚", "目录", "排版", "11 章", "附录"],
  },
  {
    domain: "coding",
    words: ["npm", "vite", "tsc", "git", "构建", "编译", "单测", "e2e", "commit", "repository", "server-go", "electron", "API", "schema", "harness"],
  },
  {
    domain: "content",
    words: ["公众号", "配图", "封面", "文案", "插画", "漫画", "小红书", "推文"],
  },
  {
    domain: "growth",
    words: ["转化率", "A/B", "SEO", "投放", "留存", "漏斗", "CRO"],
  },
];

/**
 * 分类一条事实。
 *
 * ## 为什么多命中时选"命中词最多"而不是"最先命中"
 *
 * 事实常常同时含两个域的词：
 *   "pandoc 生成的 docx 放在 coding 项目里" —— office 与 coding 各命中。
 * 按顺序取第一个会让结果取决于词表顺序（脆），按命中数取更稳定；
 * 平票时按**词表顺序**兜底（office 在前 —— 文档链路的事实归文档域更实用）。
 */
export function classifyFact(text: string): ClassifiedFact {
  const hay = String(text ?? "");
  const scores: Array<{ domain: string; hits: string[] }> = [];
  for (const { domain, words } of DOMAIN_SIGNALS) {
    const hits = words.filter((w) => hay.includes(w));
    if (hits.length > 0) scores.push({ domain, hits });
  }
  if (scores.length === 0) return { text: hay, matched: [], domain: "general" };
  let best = scores[0];
  for (const s of scores) {
    if (s.hits.length > best.hits.length) best = s;
  }
  return { text: hay, matched: best.hits, domain: best.domain };
}

/** 迁移计划：把 legacy 条目分发到各域文件。 */
export interface MemoryMigrationPlan {
  facts: ClassifiedFact[];
  /** 域 → 该域的条目文本。 */
  byDomain: Record<string, string[]>;
  /** 无法判定、将落到 general 的数量。 */
  unresolved: number;
  /** 一次人可读的摘要，供 UI/日志展示。 */
  summary: string;
}

/**
 * 生成迁移计划（**纯函数，不碰磁盘**）。
 *
 * 拆成"先出计划、再执行"两步的原因：迁移会改用户的数据。
 * 一个只会执行、不能先看的迁移，出问题时无法排查 —— 用户只会看到
 * "我的记忆全没了"，却说不出哪一步错了。
 */
export function planMemoryMigration(content: string, bullets: string[]): MemoryMigrationPlan {
  const facts = bullets.map((b) => classifyFact(b));
  const byDomain: Record<string, string[]> = {};
  for (const f of facts) {
    (byDomain[f.domain] ??= []).push(f.text);
  }
  const unresolved = byDomain.general?.length ?? 0;
  const parts = Object.entries(byDomain)
    .map(([d, list]) => `${d}=${list.length}`)
    .join("，");
  return {
    facts,
    byDomain,
    unresolved,
    summary:
      facts.length === 0
        ? "无可迁移条目"
        : `共 ${facts.length} 条 → ${parts}${unresolved > 0 ? `（其中 ${unresolved} 条无法判定，落 general 保持共享）` : ""}` +
          (content.length ? `；源文件 ${content.length} 字符` : ""),
  };
}

/** 渲染某个域的记忆文件内容。
 *
 * 保留原标题（若有），并在标题下写明域 —— 用户打开文件时能立刻
 * 知道"这份只在这个智能体里生效"，否则很容易以为改了不生效。
 */
export function renderDomainMemory(domain: string, bullets: string[], header?: string | null): string {
  const h = header?.trim() || "# 项目记忆";
  const lines = [h, "", `<!-- 作用域：${domain}（仅此域的智能体注入） -->`, ""];
  for (const b of bullets) lines.push(`- ${b}`);
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

/**
 * 从通用层里剔除「已分发到其他域」的条目。
 *
 * ## 为什么必须有这一步（这是分域能否真正生效的关键）
 *
 * 迁移只复制不删，所以迁移后通用 MEMORY.md 里**仍然有**那 7 条 office 事实。
 * 如果直接 `域文件 + 通用层` 合并注入，结果是：
 *   · office 智能体看到 7 条（来自域文件）+ 7 条（来自通用层）= 重复两遍；
 *   · coding 智能体照样看到那 7 条 —— **分域完全没生效**。
 *
 * 实测印证（2026-10-25）：迁移完成后 coding 智能体仍注入 8 条，
 * 其中 7 条是 office 域事实。只看"域文件写成功"会以为做完了。
 *
 * ## 判据为什么用"文本出现在任一域文件里"
 *
 * 不用"是否 general 域"来判断：一条事实可能被人工挪进域文件，而通用层
 * 里那份还在（用户手改的常见形态）。按**内容是否已存在于某个域文件**
 * 剔除，能同时覆盖迁移残留与人工复制两种情况。
 *
 * @param generalBullets 通用层条目
 * @param domainBullets  所有域文件的条目合集
 * @returns 应保留在通用层的条目（即尚未被任何域认领的）
 */
export function retainUnclaimedGeneral(
  generalBullets: string[],
  domainBullets: string[],
): { kept: string[]; claimedCount: number } {
  const claimed = new Set(domainBullets.map((b) => normalizeFact(b)));
  const kept: string[] = [];
  let claimedCount = 0;
  for (const b of generalBullets) {
    if (claimed.has(normalizeFact(b))) claimedCount++;
    else kept.push(b);
  }
  return { kept, claimedCount };
}

/**
 * 事实比较归一化：去掉空白与标点。
 *
 * 中文事实的标点写法极不统一（有时全角有时半角、有时结尾有句号），
 * 按原样比会把同一条判成两条 —— 后果是通用层剔不掉，重复注入。
 */
export function normalizeFact(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 记忆文件相对路径（相对 `<workspace>/<tenant>/memory/`）。
 *
 * 兼容层：`general` 与遗留文件同名（`MEMORY.md`）—— 因为
 * "不声明域的智能体"和"通用事实"都该读同一份，否则升级瞬间
 * 所有智能体都看不到历史记忆。
 */
export function memoryFileForDomain(domain: string | undefined): string {
  const d = String(domain ?? "").trim().toLowerCase();
  if (!d || d === "general") return "MEMORY.md";
  return path.join("domains", `${sanitizeDomain(d)}.md`);
}

/** 域名做文件名前必须清洗：域名可能来自用户输入（设置页自由填）。 */
export function sanitizeDomain(domain: string): string {
  const s = String(domain ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // 空串会退化成 ".md"（隐藏文件），必须兜底
  return s || "general";
}
