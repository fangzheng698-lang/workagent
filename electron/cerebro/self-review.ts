/**
 * 完成自评（Completion Self-Review）—— 借鉴 Cerebro harness 的 self_review.go。
 *
 * ## 为什么值得抄
 *
 * 原实现的注释说清了价值：
 *   生成是发散性创作（高出错率），评审是收敛性判断（低出错率）——
 *   同一个模型在这两个任务上表现差异很大，自评是有效的。
 *
 * 桌面版之前的问题：模型说完"已完成"就算了。经常是做了一半、
 * 或改完没验证、或前后自相矛盾，用户要自己逐个核对才发现。
 * 这一层用**同一个模型**跑一次独立请求，按清单复核，把"假完成"
 * 显性化 —— 成本是一次小调用（无工具、温度 0、限 1024 token）。
 *
 * ## 三条设计铁律（照抄原实现）
 *
 * 1. **fail-open**：自评失败绝不影响主链路。解析失败、超时、网络错误
 *    一律返回 null，不抛异常、不阻塞、不弹错误。
 * 2. **严格 JSON + 容错提取**：先剥 markdown 围栏，再取首尾大括号之间
 *    的内容；仍解析失败就放弃（不猜）。
 * 3. **截断而非全量**：超长输出只复核前 16000 字符 —— 全量既贵又可能
 *    撑爆上下文，而结构和主要问题在前 16K 里已经能看出来。
 *
 * 与 Cerebro 的差异：那边用 env 开关（默认关）；这里默认**开**，
 * 因为桌面版是给人用的，用户需要这个信号，而不是多一个要配的环境变量。
 */

/** 自评结论。 */
export interface SelfReviewResult {
  /** 0.0 ~ 1.0，低于 0.5 表示有明显质量问题。 */
  confidence: number;
  /** 具体问题列表，无问题为空数组。 */
  issues: string[];
  /** pass 无明显问题 | flag 有小问题 | fail 有严重问题需重做。 */
  verdict: "pass" | "flag" | "fail";
}

/**
 * 清单式提示词。
 *
 * 为什么用"逐项回答是/否"而不是"这个好不好"：开放式提问会让模型
 * 对着自己的幻觉再幻觉一遍；二值化检查项能逼它落到具体事实上。
 * 这段与 Cerebro 原实现保持一致（中文清单，四类高频问题）。
 */
const REVIEW_PROMPT = (userTask: string, output: string) => `你是质量审查员。请逐项检查以下智能体输出是否合格。

【用户任务要求】
${userTask}

【智能体输出内容】
${output}

【检查清单】逐项回答 "是" 或 "否"：
1. 输出是否回应了用户的核心要求？如否，列出遗漏项
2. 输出内部是否有明显自相矛盾？（如前面说5章后面列出8章、方案推荐A结论却说B）
3. 输出中的数据或事实是否有明显不合理？（如脱离实际的数字、编造的文件名）
4. 输出结构是否完整？（有头有尾，没有明显截断）

请只输出 JSON，不要多余文字：
{"confidence": 0.85, "verdict": "pass", "issues": []}

- confidence: 0.0 ~ 1.0，低于 0.5 表示有明显质量问题
- verdict: "pass" 无明显问题 | "flag" 有小问题但不影响使用 | "fail" 有严重问题需要重做
- issues: 列出发现的具体问题，无问题则为空数组 []`;

/** 复核上限：16000 字符 ≈ 4K token，够看出结构与主要问题。 */
const MAX_REVIEW_LEN = 16_000;
/** 自评超时：超过就别等了，主链路更重要。 */
const TIMEOUT_MS = 45_000;

export interface ReviewTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * 执行自评。任何失败都返回 null（fail-open）。
 *
 * @param target  复用当前会话的网关配置（同一个模型）
 * @param userTask 本轮用户原始请求
 * @param output   模型最终答复
 */
export async function selfReview(
  target: ReviewTarget | null,
  userTask: string,
  output: string,
): Promise<SelfReviewResult | null> {
  if (!target?.baseUrl || !target.model) return null;
  if (!userTask.trim() || !output.trim()) return null;

  const truncated =
    output.length > MAX_REVIEW_LEN
      ? `${output.slice(0, MAX_REVIEW_LEN)}\n\n[...输出被截断，已评估前 ${MAX_REVIEW_LEN} 字符...]`
      : output;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${target.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: target.model,
        // 温度 0：复核要的是稳定判断，不是创意
        temperature: 0,
        max_tokens: 1024,
        messages: [
          { role: "system", content: "你是一个质量审查工具。只输出 JSON，不要任何多余文字。" },
          { role: "user", content: REVIEW_PROMPT(userTask, truncated) },
        ],
      }),
    });
    if (!res.ok) {
      console.warn(`[self-review] HTTP ${res.status}，跳过（fail-open）`);
      return null;
    }
    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    let content = (payload.choices?.[0]?.message?.content ?? "").trim();
    if (!content) return null;

    // 剥 markdown 围栏（模型经常包一层 ```json）
    content = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    // 仍不是以 { 开头：取首尾大括号之间的内容
    if (!content.startsWith("{")) {
      const s = content.indexOf("{");
      const e = content.lastIndexOf("}");
      if (s >= 0 && e > s) content = content.slice(s, e + 1);
    }

    let parsed: { confidence?: unknown; verdict?: unknown; issues?: unknown };
    try {
      parsed = JSON.parse(content);
    } catch {
      console.warn(`[self-review] JSON 解析失败，跳过（fail-open）：${content.slice(0, 160)}`);
      return null;
    }

    const verdictRaw = String(parsed.verdict ?? "").toLowerCase();
    const verdict: SelfReviewResult["verdict"] =
      verdictRaw === "fail" ? "fail" : verdictRaw === "flag" ? "flag" : "pass";
    const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, 6)
      : [];

    return { confidence, verdict, issues };
  } catch (e) {
    console.warn(`[self-review] 请求失败，跳过（fail-open）：${(e as Error).message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
