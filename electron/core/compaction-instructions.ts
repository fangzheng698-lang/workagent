/**
 * 压缩指令模板 —— 决定「摘要里必须留下什么」。
 *
 * ## 为什么要这个（实测依据）
 *
 * Pi 的默认摘要提示词（`SUMMARIZATION_PROMPT`）已经要求一个固定结构：
 * Goal / Constraints & Preferences / Progress / Key Decisions /
 * Next Steps / Critical Context，并写明「Preserve exact file paths,
 * function names, and error messages」。
 *
 * 但它是**通用**的，不认识本机的具体工作方式。真实损失出现在三类地方：
 *   1. 验收标准被压成「完成任务」—— 比如「t1/t2/t3 必须连过两次」
 *      这种可判定的门槛，摘要一旦丢掉，恢复后模型会以为做完了；
 *   2. 失败的方向被丢掉 —— 摘要只记「试过 X」，不记「X 因为 Y 不行」，
 *      恢复后模型会重试一遍已经证明无效的路径；
 *   3. 未决问题消失 —— 「还在等用户确认 A 还是 B」这类状态最容易被
 *      压掉，因为它在对话里往往只有一句话，却决定下一步做什么。
 *
 * ## 为什么用「追加 focus」而不是「替换默认提示词」
 *
 * `generateSummaryWithUsage` 的做法是
 * `basePrompt + "\n\nAdditional focus: " + customInstructions`。
 * 也就是说传指令只会**追加**，不会替换。这是好事：
 *   · SDK 的固定栏位（Goal/Progress/...）保留，结构不乱；
 *   · 我们的领域要求叠加在最后，模型两边都能满足；
 *   · 未来 Pi 升级改默认提示词，我们的补充依然适用（不会因为
 *     抄了一份旧模板而把新版的改进覆盖掉）。
 *
 * 所以这里的输出刻意**短**：只补默认提示词没覆盖的、且丢了代价最高的。
 * 写长了会稀释默认栏位的注意力，反而更容易丢关键信息。
 */

/**
 * 压缩摘要必须保留的栏目（默认提示词没明确要求的部分）。
 *
 * 每一条都对应一种**已被观察到**的损失：
 * - 验收标准 → 压成「完成」就丢判定依据
 * - 失败方向 → 恢复后重试无效路径
 * - 未决问题 → 不知道下一步该问谁
 * - 用户否定过的方案 → 恢复后再提一次，用户会烦
 */
const FOCUS_ITEMS: ReadonlyArray<{ title: string; body: string }> = [
  {
    title: "验收标准（逐字保留）",
    body:
      "把用户给出的可验证门槛原样抄下来（命令、阈值、次数、文件名）。" +
      "不要改写成「已完成」或「基本达成」——这些标准是判断能否收尾的唯一依据。",
  },
  {
    title: "失败与否定（方向 + 原因）",
    body:
      "已经试过但**失败**的路子，写清「做了什么 + 因为什么不行」；" +
      "用户明确否决过的方案也列出。只写「试过 X」会让后续重复同一条死路。",
  },
  {
    title: "未决问题与待确认项",
    body:
      "仍在等用户决定的事项，写明「选项 + 各自代价 + 当前倾向」。判断不了就写「待确认」，不要留空。",
  },
  {
    title: "不变量与会话记录（禁止改写）",
    body:
      "项目不变量和会话记录由系统每轮原样注入，不在摘要里。" +
      "禁止把它们改写成「已处理」「基本达成」或任何概括。摘要里不要复述这两份原文。",
  },
  {
    title: "关键事实的出处",
    body:
      "结论性的数字、路径、配置值标明来源（哪个文件、哪条命令、哪次实测）。" +
      "没有出处的结论在恢复后无法复核，等于不可用。",
  },
];

/**
 * 生成压缩指令。
 *
 * @param opts.domains 当前智能体的技能域（用于提示摘要关注该领域的产出物）
 * @param opts.workspaceHint 工作区一句话说明（可选；帮助模型区分「本项目的约定」与「通用做法」）
 */
export function buildCompactionInstructions(opts?: {
  domains?: string[];
  workspaceHint?: string;
}): string {
  const parts: string[] = [];
  parts.push("本次摘要面向一个长期运行的编码/交付智能体，恢复后要继续干活。以下必须保留：");
  parts.push("");
  for (const it of FOCUS_ITEMS) {
    parts.push(`- ${it.title}：${it.body}`);
  }

  const domains = (opts?.domains ?? []).map((d) => String(d).trim()).filter(Boolean);
  if (domains.length > 0) {
    parts.push("");
    parts.push(
      `当前工作领域：${domains.join(" / ")}。摘要中对产出物的描述要落到具体文件名与位置，` +
        "不要只写「生成了文档」这类无法接续的说法。",
    );
  }

  const hint = String(opts?.workspaceHint ?? "").trim();
  if (hint) {
    parts.push("");
    parts.push(`工作区背景：${hint}`);
  }

  return parts.join("\n").trim();
}

/**
 * 校验一份真实摘要是否守住了这些栏位（门禁用）。
 *
 * ## 为什么不做成「正则必须匹配」
 *
 * 摘要由模型生成，措辞每次不同。用固定正则判「有没有保留验收标准」
 * 会得到大量假阴性，然后这个门禁就会被关掉 —— 那才是最坏结果。
 * 所以这里只判两件事：
 *   1. 摘要里是否出现了用户原始门槛的关键 token（命令名、数字、文件名）；
 *   2. 摘要长度是否合理（过短几乎必然丢了东西）。
 *
 * 调用方传入 `requiredTokens`（从真实任务里取），由门禁脚本负责构造。
 */
export function checkSummaryFidelity(
  summary: string,
  requiredTokens: string[],
  opts?: { minChars?: number },
): { ok: boolean; missing: string[]; length: number; minChars: number } {
  const text = String(summary ?? "");
  const minChars = opts?.minChars ?? 200;
  const missing = requiredTokens.filter((t) => {
    const tok = String(t ?? "").trim();
    if (!tok) return false;
    return !text.includes(tok);
  });
  return {
    ok: missing.length === 0 && text.length >= minChars,
    missing,
    length: text.length,
    minChars,
  };
}
