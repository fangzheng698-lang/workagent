/**
 * 技能质量评分 —— 纯静态分析，不调模型。
 *
 * ## 为什么是静态，而不是像 darwin-skill 那样跑 judge
 *
 * darwin.skill 的核心是「spawn 独立 judge 盲评」，但它自己引用的 SkillLens
 * 数据说 LLM 自评准确率只有 46.4%，绝对分噪音 ±8 —— 那份分数用来排序可以，
 * 用来卡门禁就是随机拒。
 *
 * 而且 Cortex 暴露给模型的工具集里**没有派发子 agent 的能力**（实测 40 个
 * 工具：read/bash/powershell/edit/write/grep/find/ls/codemode/tool_search/
 * fetch/web_search/task_list/capability_search/install_capability + playwright MCP）。
 * `multiAgent` 是 UI 动作，不是模型可调的。所以在 Cortex 里跑 darwin 只会
 * 落到它的 `dry_run` 兜底分支 —— 而它自己写「dry_run 比例 > 30% → 评估失效」。
 *
 * 结论：**只借它的 rubric，不借它的执行方式**。静态分析能做到的三件事，
 * 恰好是这套 rubric 里最硬的骨架：
 *
 *   1. 结构可判（有章节吗、步骤有编号吗、引用路径存在吗）
 *   2. 反模式可检（模糊措辞、无失败分支、无黑名单）
 *   3. 结果确定（同一份 SKILL.md 永远得同一分，CI 才能卡）
 *
 * 「实测表现」那一维（darwin 权重 23）静态测不了，本模块**不假装能测**：
 * 直接不计入，总分按剩余维度归一化到 100，并在报告里明说缺这一维。
 * 虚报一个测不出的维度比不测更糟 —— 那是本仓库反复踩的「假绿」。
 *
 * ## 为什么按「加权短板」而不是「原始分最低」排序
 *
 * darwin 的 issue #18 记过这个坑：dim9 权重 6、原始分最低被优先修，
 * 而 dim8 权重 23、加权短板更大却 4 轮没动。修低权重维度制造进步幻觉。
 * 所以报告按 `weight × gap` 排序，告诉人「先改哪个才真的涨分」。
 */

/** 单个维度的评分结果。 */
export interface DimScore {
  /** 维度 id（稳定，供测试断言）。 */
  id: string;
  label: string;
  /** 权重（满分时该维度贡献的分数，全部加起来 = 100）。 */
  weight: number;
  /** 0-10 的实际得分。 */
  score: number;
  /** 该维度的加权短板 = weight × (10 - score) / 10，单位是「还能涨多少总分」。 */
  gap: number;
  /** 扣分理由（空数组 = 满分）。 */
  reasons: string[];
}

export interface SkillReport {
  name: string;
  file: string;
  /** 归一化到 100 的总分。 */
  total: number;
  dims: DimScore[];
  /** 加权短板最大的维度（先改这个）。 */
  weakest: string;
  /** 一行摘要，给控制台用。 */
  line: string;
}

/** 前端只在 UI 展示时用；评分本身不依赖它。 */
export const RUBRIC: Array<{ id: string; label: string; weight: number }> = [
  { id: "frontmatter", label: "frontmatter 质量", weight: 7 },
  { id: "workflow", label: "工作流清晰度", weight: 14 },
  { id: "failure", label: "失败模式编码", weight: 14 },
  { id: "checkpoint", label: "检查点设计", weight: 6 },
  { id: "specificity", label: "可执行具体性", weight: 20 },
  { id: "resources", label: "资源整合度", weight: 5 },
  { id: "structure", label: "整体架构", weight: 14 },
  { id: "blacklist", label: "反例与黑名单", weight: 8 },
  { id: "neutrality", label: "runtime 中立性", weight: 12 },
];

const WEIGHT_OF = new Map(RUBRIC.map((r) => [r.id, r.weight]));

/**
 * 软化措辞 —— darwin 的「可执行具体性」维度核心检查项。
 *
 * ## 为什么要抓这些词
 *
 * 技能正文是**直接对模型下指令**。写「建议先看目录」和写「先 ls 目录」，
 * 模型行为完全不同：前者可以不做，后者跑不掉。软化词把「必须」稀释成
 * 「可以考虑」，技能就退化成了参考读物。
 *
 * ## 为什么排除代码块与引用
 *
 * 技能里常有 `# 建议这样写` 这类**示例内容**（如 writing-skills 教人写
 * 技能时会举反例）。把代码块/引用里的字也算进来会误判。所以统计前先
 * 剔除围栏代码块与行内反引号。
 */
const SOFT_WORDS = [
  "建议", "可以考虑", "根据情况", "灵活把握", "视情况而定",
  "酌情", "适当地", "可以选择性", "必要时可以", "尽量",
];

/**
 * 失败分支的信号词。
 *
 * ## 为什么要卡得这么严（第一版踩过坑）
 *
 * 第一版把 `fail` / `失败` / `error` 单独当信号，结果 `writing-skills` 因为
 * "watch them fail"（这是它的 TDD 方法论术语，指**故意让测试失败**）被判为
 * "写了失败分支"，而它实际上一条运行时失败路径都没写。同理正文里
 * "error messages" 出现在举例表格中也被误计。
 *
 * 正确判据是**运行失败后的处置**：必须同时出现「失败条件」和「改做什么」。
 * 所以这里只保留有明确处置语义的词，把裸的 fail/error 去掉 ——
 * 宁可漏判（少扣分）也不要错判（把好技能打低，人会不再信这个分）。
 */
const FAILURE_SIGNALS = [
  "失败时", "失败则", "失败后", "如果失败", "若失败", "失败就",
  "报错时", "报错则", "回退", "fallback", "降级", "重试", "retry",
  "错误处理", "异常处理", "无法访问", "超时则", "否则",
  /**
   * 英文等价信号。
   *
   * 这批技能有相当一部分是英文写的（superpowers 全部、dingtalk 系列）。
   * 只认中文信号会让英文技能在「信号偏少」这一项上系统性吃亏 ——
   * 明明写了 `if send returns no bizId` / `not found`，却数不出来。
   *
   * 后三个（`can't be fixed` / `is the wrong answer` / `breaks`）是**方法论
   * 类**技能的失败表述：它们的失败不是命令报错，而是"这条路走不通"。
   * 不补这几个，copy-editing / popup-cro 这类永远被判"没有失败分支"。
   */
  "not found", "command not found", "fails", "failed", "if .* fail",
  "when .* fail", "on error", "re-?run", "re-?encode", "stop and", "mark .* unverified",
  "can'?t be fixed", "is the wrong answer", "breaks", "goes wrong", "won'?t fix",
];

/**
 * 检查点信号（darwin 要求显性标记，不接受「建议暂停」这类软措辞）。
 */
const CHECKPOINT_SIGNALS = ["CHECKPOINT", "STOP", "🔴", "🛑", "确认后", "等待用户", "先问用户", "征得", "经用户确认"];

/** 反例/黑名单的章节标题信号（中英都覆盖）。 */
const BLACKLIST_HEADINGS = [
  "反例", "禁止", "不要", "黑名单", "禁止事项", "常见错误", "避免",
  "anti-pattern", "antipattern", "common mistakes", "pitfalls", "do not", "don't",
  "mistake", "wrong", "forbidden", "blacklist", "avoid",
];

/** 元技能/写作标准类技能：它们**本该**引用具体路径，跳过中立性扣分。 */
export const META_SKILL_HINTS = ["writing-skills", "skill-creator", "create-skill", "skill-standards"];

/** 剔除围栏代码块与行内反引号内容后的纯正文。 */
export function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** 解析 frontmatter。畸形输入返回 null 而不是抛 —— 用户会从网上拷各种格式。 */
export function splitFrontmatter(raw: string): { name: string; description: string; body: string } | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const head = text.slice(3, end);
  const body = text.slice(end + 4);
  const field = (k: string): string => {
    /* 单行 key: value 与单引号/双引号包裹都能取到 */
    const m = new RegExp(`^${k}\\s*:\\s*(.+)$`, "m").exec(head);
    if (!m) return "";
    return m[1].trim().replace(/^["']|["']$/g, "");
  };
  return { name: field("name"), description: field("description"), body };
}

/** 统计一段文本里命中了哪些模式（不重复计数）。 */
function hitsOf(text: string, patterns: string[]): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    if (new RegExp(p, "i").test(text)) out.push(p);
  }
  return out;
}

/** 统计软化词的**出现次数**（不是种类）。 */
export function countSoftWords(text: string): { total: number; found: string[] } {
  const found: string[] = [];
  let total = 0;
  for (const w of SOFT_WORDS) {
    const n = text.split(w).length - 1;
    if (n > 0) {
      total += n;
      found.push(`${w}×${n}`);
    }
  }
  return { total, found };
}

/**
 * 给一个技能打分。
 *
 * @param raw SKILL.md 原文
 * @param file 绝对路径（`resources` 维度据此校验随包引用是否可达）
 * @param exists 文件存在性探测（默认注入，便于单测替换）
 */
export function scoreSkill(
  raw: string,
  file: string,
  exists: (p: string) => boolean,
): SkillReport {
  const fm = splitFrontmatter(raw);
  const body = fm?.body ?? raw;
  const prose = stripCode(body);
  const dims: DimScore[] = [];

  const push = (id: string, score: number, reasons: string[]) => {
    const weight = WEIGHT_OF.get(id) ?? 0;
    const s = Math.max(0, Math.min(10, score));
    dims.push({
      id,
      label: RUBRIC.find((r) => r.id === id)?.label ?? id,
      weight,
      score: s,
      gap: Math.round(((weight * (10 - s)) / 10) * 100) / 100,
      reasons,
    });
  };

  /* ── 1. frontmatter ── */
  {
    const r: string[] = [];
    let s = 10;
    if (!fm) {
      push("frontmatter", 0, ["没有 frontmatter（`---` 块），技能无法被加载器解析"]);
    } else {
      if (!fm.name) { s -= 5; r.push("缺 name"); }
      if (!fm.description) { s -= 5; r.push("缺 description（模型据此判断何时用这个技能）"); }
      else {
        const d = fm.description;
        if (d.length > 1024) { s -= 2; r.push(`description ${d.length} 字符，超过 1024`); }
        /**
         * 空话尾巴：darwin 的 dim1 明文禁止。
         *
         * ## 为什么先截尾部还不够（自检抓到的坑）
         *
         * 第一版只查结尾 30 字符。但短描述（「处理文件。」）不到 30 字符，
         * 整个字符串就是尾巴 —— 于是「建议根据情况灵活把握」写在中间也
         * 漏判。现在两段都查：短描述整句查，长描述查尾部。
         *
         * 短描述整句查不会误伤：描述短到 30 字符还敢塞软话，那就是没有
         * 有效信息。长描述只查尾部，因为中间出现「根据情况」可能是在
         * 正常描述执行细节。
         */
        const softTail = /(灵活应用|灵活运用|根据情况|视情况|酌情|适当调整|灵活把握)/;
        const short = d.length <= 40;
        const region = short ? d : d.slice(-30);
        if (softTail.test(region)) {
          s -= 3;
          r.push("description 有空话（灵活应用/根据情况…），没说明何时用");
        }
        /* 触发词：让模型知道什么话该激活它 */
        if (!/(use when|when to use|何时用|使用场景|触发|用于|当.*时|什么情况下)/i.test(d)) {
          s -= 2;
          r.push("description 没写触发条件（use when / 何时用）");
        }
      }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(fm.name || "")) {
        s -= 2;
        r.push(`name 不是 kebab-case：${fm.name || "(空)"}`);
      }
    }
    push("frontmatter", s, r);
  }

  /* ── 2. 工作流清晰度 ── */
  {
    const r: string[] = [];
    let s = 10;
    const numbered = (prose.match(/^\s*(?:\d+[.、)]|[-*]\s+(?:Step|步骤)\s*\d+)/gim) ?? []).length;
    const hasSteps = /##+\s*(workflow|步骤|流程|implementation|how to|执行|getting started)/i.test(body);
    if (!hasSteps && numbered < 3) { s -= 5; r.push("没有明确的工作流章节，也几乎没有编号步骤"); }
    else if (numbered < 3) { s -= 3; r.push(`只有 ${numbered} 条编号步骤，流程不够可执行`); }
    /* 「每步有输入/输出」很难静态判，这里只查是否给了可核对的产出物描述 */
    if (!/(输出|产出|result|output|完成后|结果|生成)/i.test(prose)) {
      s -= 3;
      r.push("没有说明每步产出什么（缺输出/结果描述）");
    }
    push("workflow", s, r);
  }

  /* ── 3. 失败模式编码 ── */
  {
    const r: string[] = [];
    let s = 10;
    /**
     * 失败维度用**保留行内反引号**的正文（只去掉围栏代码块）。
     *
     * ## 为什么不用全局的 `prose`
     *
     * `prose` 把行内反引号内容也剥了（那是为了统计软化措辞时不被示例
     * 干扰）。但失败症状恰恰**通常写在反引号里** —— `` `dws: command
     * not found` ``、`` `lint` 退出非零 ``。用 `prose` 会把症状抹掉，
     * 导致英文技能写得再好也判"没有失败分支"（实测 dingtalk-aicard）。
     */
    const failureText = body.replace(/```[\s\S]*?```/g, " ");
    const hits = hitsOf(failureText, FAILURE_SIGNALS);
    if (hits.length === 0) {
      s -= 7;
      r.push("只写正向流程，没有任何失败分支（命令失败/文件不存在/超时怎么办）");
    } else if (hits.length < 3) {
      s -= 3;
      r.push(`失败分支信号偏少（仅命中：${hits.slice(0, 3).join("、")}）`);
    }
    /**
     * 显式分支：条件与处置必须成对出现。
     *
     * ## 为什么只看关键词不够（第一版踩过坑）
     *
     * `writing-skills` 的 "watch them fail" 是它的 TDD 方法论术语（故意
     * 让测试失败），不是运行失败路径。只数字面命中会把它判成"有失败分支"。
     *
     * ## 为什么要认表格（第二版踩过坑）
     *
     * 补完失败章节后发现分数没涨：真实技能写失败处置的**主流形式是表格**
     * ——「症状 | 原因 | 处置」三列，条件和处置天然分在不同列、不在同一行。
     * 只认「如果 X 失败 → 改做 Y」这种单句，会把写得好的表格式失败表
     * 全部判成「没有显式分支」。
     *
     * 三种形态都算：
     *   1. 单句：如果 X 失败 → 改做 Y
     *   2. 表格行：一行里既有失败症状，又有列分隔符和处置动词
     *   3. 失败专章：标题里带「失败/troubleshooting/error」，且整节有 ≥2 行表
     */
    const inlineBranch = /(如果|若|当|when|if)[^\n]{0,50}(失败|报错|不存在|超时|无权限|fail|error)[^\n]{0,80}(则|就|改|先|再|→|->|，)/i;
    /**
     * 表格行判定。
     *
     * 要求同一行同时出现：① 一个失败症状词 ② 至少两个 `|`（说明是表格行，
     * 不是普通句子）③ 一个处置动词。这样能认出「症状 | 原因 | 处置」的
     * 每一行，又不会被正文里随便一句带 `|` 的话骗到。
     */
    const SYMPTOM = "(失败|报错|错误|不存在|超时|无权限|未安装|未登录|为空|越界|超限|拒绝|not found|command not found|failed|error|missing|lacks|invalid|false|unavailable|ambiguous|wrong|breaks|can't|cannot|unclear|no proof|premature)";
    const ACTION = /(处置|解决|改为|改用|先|再|换|停手|保留|告知|重试|→|不要|请|执行|检查|stop|tell|report|re-?run|re-?encode|rename|ask|mark|add|read|fix|use|check|do not|never|keep|say|recommend|route|flag|decline|cut scope|recompute|hand off|segment|state|propose)/i;
    const isTableRow = (line: string) => (line.match(/\|/g) ?? []).length >= 2 && ACTION.test(line);

    /* 表格行里带字面失败症状的（最直接的一种） */
    const symptomRows = (failureText.match(
      new RegExp(`^.*\\|.*${SYMPTOM}.*\\|.*$`, "gim"),
    ) ?? []).filter(isTableRow);

    /**
     * 失败专章里的表格 —— **不再要求每行含症状词**。
     *
     * ## 为什么（第三版踩过坑）
     *
     * 方法论类技能（copy-editing、popup-cro）的失败不是"命令报错"，而是
     * "这条路走不通"：`The offer itself is unclear`、`There is no proof
     * anywhere`。逐字找「失败/error」永远找不到，但它们**确实是在写失败
     * 处置**——标题已经声明了，表格也有明确的 Action 列。
     *
     * 所以：章节标题声明了失败/阻塞语境时，只要表格有 ≥2 行、且行里有
     * 处置动作，就认。约束放在"必须有 Action 列的内容"，而不是症状用词。
     */
    /**
     * 「这是失败语境」的章节标题。
     *
     * ## 为什么要收这么宽的标题（第三版踩过坑）
     *
     * 方法论类技能不会写「失败」二字，它们写的是问题的另一面：
     * `When psychology backfires`、`When an idea can't be executed`、
     * `When the copy can't be fixed`。这些标题**语义上就是失败处置**，
     * 只是用词不同。
     *
     * 但也不能无限宽（否则任何 `## When ...` 都算）。约束是：标题里必须有
     * 一个"走不通/反噬/阻塞"语义的词，而且**表格必须有 Action 列内容**
     * （见 sectionRows）。真正决定严格性的是表格内容，不是标题。
     */
    const FAIL_SECTION_RE =
      /^#{2,4}\s*.*(失败|troubleshooting|error handling|失败时|backfires|can'?t be fixed|can'?t be executed|wrong answer|goes wrong|breaks|doesn'?t fit|won'?t|when .* (fail|break|blocked|missing|not available))/im;
    const sectionRows = (() => {
      const secIdx = failureText.search(FAIL_SECTION_RE);
      if (secIdx < 0) return [];
      const tail = failureText.slice(secIdx);
      return (tail.match(/^\|.*\|.*$/gm) ?? []).filter(isTableRow);
    })();

    const tableRow = [...new Set([...symptomRows, ...sectionRows])];
    const hasFailSection = FAIL_SECTION_RE.test(body);

    const hasBranch = inlineBranch.test(failureText) || tableRow.length >= 3 || (hasFailSection && tableRow.length >= 2);
    if (!hasBranch) {
      s -= 3;
      r.push('缺「如果 X 失败 → 改做 Y」的显式分支（单句或「症状|原因|处置」表格都算）');
    }
    push("failure", s, r);
  }

  /* ── 4. 检查点设计 ── */
  {
    const r: string[] = [];
    let s = 10;
    const hits = hitsOf(body, CHECKPOINT_SIGNALS);
    const destructive = /(rm\s|删除|覆盖|publish|发布|push|提交|安装|install|deploy)/i.test(prose);
    if (hits.length === 0) {
      if (destructive) {
        s -= 6;
        r.push("有破坏性/对外操作，但没有显性检查点（CHECKPOINT / STOP / 🔴）");
      } else {
        s -= 2;
        r.push("没有显性检查点（纯读取类技能可以接受，但建议至少有一处确认）");
      }
    }
    push("checkpoint", s, r);
  }

  /* ── 5. 可执行具体性 ── */
  {
    const r: string[] = [];
    let s = 10;
    const soft = countSoftWords(prose);
    if (soft.total >= 3) {
      s -= Math.min(6, 3 + Math.floor((soft.total - 3) / 2));
      r.push(`软化措辞 ${soft.total} 处（${soft.found.slice(0, 4).join("、")}）—— 把「必须」稀释成「可以考虑」`);
    } else if (soft.total > 0) {
      s -= soft.total;
      r.push(`软化措辞 ${soft.total} 处（${soft.found.join("、")}）`);
    }
    /* 具体性正面信号：命令、路径、代码块、显式参数 */
    const concrete = (body.match(/```/g) ?? []).length / 2 + (prose.match(/[a-z-]+\s+--?[a-z]/g) ?? []).length;
    if (concrete === 0) {
      s -= 3;
      r.push("没有任何命令/代码示例，全是散文描述");
    }
    push("specificity", s, r);
  }

  /* ── 6. 资源整合度 ── */
  {
    const r: string[] = [];
    let s = 10;
    const dir = file.replace(/\/[^/]+$/, "");
    const refs = [...body.matchAll(/(?:^|[\s(（`])((?:references|scripts|templates|assets)\/[A-Za-z0-9_.\-/]+)/g)]
      .map((m) => m[1].replace(/[.,;)]+$/, ""));
    /**
     * 模板占位符不算缺失。
     *
     * `references/xxx.md`、`scripts/<name>.mjs` 这类是**写作示范**（教人
     * 按什么形状引用随包文件），不是真的引用。第一版把 `references/xxx.md`
     * 判成缺失文件并扣了 4 分 —— 这是假缺陷，会让人不信任报告。
     *
     * 判据落在**文件名主干**上：`xxx.md` 的主干是 `xxx`，属占位；
     * 但 `xxx-notes.md` 主干是 `xxx-notes`，那可能是真文件，不豁免。
     */
    const isPlaceholder = (p: string) => {
      const base = (p.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "");
      return (
        /^(xxx|foo|bar|example|sample|\$\{?[a-z_]+\}?|\[[^\]]+\])$/i.test(base) ||
        /^<[^>]+>$/.test(base) ||
        base === "..." ||
        /\{|\}|\.\.\./.test(p)
      );
    };
    const uniq = [...new Set(refs)].filter((p) => !isPlaceholder(p));
    const missing = uniq.filter((p) => !exists(`${dir}/${p}`));
    if (missing.length) {
      s -= Math.min(8, missing.length * 4);
      r.push(`${missing.length} 个随包引用不存在：${missing.slice(0, 3).join("、")}`);
    }
    push("resources", s, r);
  }

  /* ── 7. 整体架构 ── */
  {
    const r: string[] = [];
    let s = 10;
    const lines = body.split("\n").length;
    const headings = (body.match(/^#{1,4}\s+\S/gm) ?? []).length;
    if (lines > 500) {
      s -= 3;
      r.push(`正文 ${lines} 行，超过 500 行（应拆到 references/）`);
    }
    if (headings === 0) { s -= 5; r.push("没有任何标题，整篇是平铺直叙"); }
    else if (headings < 3 && lines > 40) { s -= 3; r.push(`仅 ${headings} 个标题，结构层次不足`); }
    /* 冗余/套话 */
    const filler = (prose.match(/(说白了|换句话说|首先.*其次|综上所述|众所周知|不难发现)/g) ?? []).length;
    if (filler > 0) { s -= Math.min(4, filler); r.push(`套话 ${filler} 处`); }
    push("structure", s, r);
  }

  /* ── 8. 反例与黑名单 ── */
  {
    const r: string[] = [];
    let s = 10;
    const headingsAll = (body.match(/^#{1,6}\s+.*$/gm) ?? []).join("\n");
    const hasSection = BLACKLIST_HEADINGS.some((h) => new RegExp(h, "i").test(headingsAll));
    /**
     * 正文层的禁止句式。
     *
     * ## 为什么不能只看章节标题（第一版踩过坑）
     *
     * 第一版只查标题有没有「Common Mistakes / 反例」，结果 `copywriting`
     * 被判 2 分 —— 可它正文里到处是 `Avoid jargon`、`Don't try to say
     * everything everywhere`。禁止项明明写了，只是没单独开章节。
     *
     * 但也不能只数正文：零散一句 `don't` 和真正的黑名单清单不是一回事。
     * 所以分级：
     *   · 有专章 → 满分基线
     *   · 无专章但正文有 ≥3 处禁止句式 → 扣 2（内容在，只是不好找）
     *   · 无专章且禁止句式 <3 处 → 扣 6（真的没写「不要做什么」）
     */
    const inline = (prose.match(/\b(don'?t|do not|never|avoid)\b|不要|禁止|避免|切勿/gi) ?? []).length;
    if (!hasSection) {
      if (inline >= 3) {
        s -= 2;
        r.push(`没有独立反例章节，但正文有 ${inline} 处禁止句式（建议收成一节，便于模型检索）`);
      } else {
        s -= 6;
        r.push(`没有「不要做什么」的反例（正文禁止句式仅 ${inline} 处）`);
      }
    }
    push("blacklist", s, r);
  }

  /* ── 9. runtime 中立性 ── */
  {
    const r: string[] = [];
    let s = 10;
    const isMeta = META_SKILL_HINTS.some((h) => file.toLowerCase().includes(h));
    /**
     * 硬编码单一 runtime 的安装/运行路径。
     *
     * 为什么要抓：这类措辞会让**别的** runtime 的 agent 判定"这不是给我用的"
     * 直接拒装（darwin 记过 nuwa-skill 被拒的例子）。Cortex 的技能根是
     * `~/.agents/skills`，写死 `~/.claude/skills/` 在 Cortex 里就是错路径。
     *
     * 元技能（writing-skills 之类）**本该**引用具体路径做示例，豁免。
     */
    if (!isMeta) {
      const bad = (prose.match(/(~\/\.claude\/skills\/|\.claude\/skills\/|Claude Code skill|Cursor only|Codex 中)/gi) ?? []).length;
      if (bad > 0) {
        s -= Math.min(8, bad * 4);
        r.push(`硬编码单一 runtime 路径/措辞 ${bad} 处（Cortex 技能根是 ~/.agents/skills）`);
      }
    }
    push("neutrality", s, r);
  }

  /* ── 汇总：按权重归一化到 100 ── */
  const sumWeight = dims.reduce((a, d) => a + d.weight, 0);
  const gained = dims.reduce((a, d) => a + d.score * d.weight, 0) / 10;
  const total = Math.round((gained / sumWeight) * 1000) / 10;
  const weakest = [...dims].sort((a, b) => b.gap - a.gap || a.score - b.score)[0];

  const name =
    fm?.name ||
    file.replace(/\/SKILL\.md$/, "").split("/").pop() ||
    "unknown";

  return {
    name,
    file,
    total,
    dims,
    weakest: weakest ? `${weakest.label}（短板 ${weakest.gap}）` : "",
    line: `${total.toFixed(1).padStart(5)}  ${name.padEnd(34)} 先改：${weakest?.label ?? "-"}`,
  };
}

/**
 * 按分数分级。门禁用它决定「仅打印」还是「失败」。
 *
 * ## 为什么门槛设得低（60）
 *
 * 这批技能是外部生态产物（~/.agents/skills 有 60+ 个），不可能为了过门禁
 * 全部重写。门禁的价值在**防止新技能把平均水平拉低**，不是逼存量立刻达标。
 * 所以：低于 60 直接红（那是有硬缺陷），60-75 黄（提示但不拦）。
 */
export function gradeOf(total: number): "pass" | "warn" | "fail" {
  if (total < 60) return "fail";
  if (total < 75) return "warn";
  return "pass";
}

/** 把一批报告排成「最该先改」的顺序。 */
export function rankWorst(reports: SkillReport[]): SkillReport[] {
  return [...reports].sort((a, b) => a.total - b.total);
}
