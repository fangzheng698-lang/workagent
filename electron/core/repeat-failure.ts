/**
 * 同错两次自动复盘 —— 触发器的**纯逻辑**（借鉴 AGH RSI 的触发语义）。
 *
 * ## 为什么单独一个文件
 *
 * 与 tool-end-trace.ts 同一条纪律：pi-runtime.ts 两万行、依赖 Electron，
 * 没法在 Node 里实例化；而"这次失败算不算同错、该不该触发复盘"是**纯判定**。
 * 抽出来才能被 node --test 直接打，而不是靠人眼看正则。
 *
 * ## 语义（对齐 AGH RSI，三处本地化）
 *
 * 1. **同错 = 同工具 + 归一化指纹相同**。归一化忽略数字、路径、长 hex、
 *    UUID、时间戳 —— 端口号变了、PID 变了、时间戳变了，根因没变，
 *    不算新错误。文本归一后再比对，空白/大小写差异不算新错误。
 * 2. **拒绝不算失败**。审批被拒、权限不足、凭据/预算类错误、用户中止
 *    或暂停 —— 这些是"系统或用户说不"，不是"做法错了"，
 *    触发复盘只会把审批规则写成"踩坑经验"。
 * 3. **每个（工具, 指纹）每会话只触发一次**。触发过就登记，
 *    第 3、4 次重放不再触发 —— 复盘是修正机会，不是失败计数器。
 *
 * 冷却与在跑互斥（120s / 一次一个）不在这里：那是运行时的调度属性，
 * 不是判定属性 —— 留在 pi-runtime 里。
 */

/** 同一错误第几次失败触发复盘。 */
export const REPEAT_FAILURE_THRESHOLD = 2;

/** 触发时随候选带回的原始报错截断上限（复盘提示词够用即可）。 */
const REASON_SNAPSHOT_CHARS = 500;

/**
 * 是否属于"拒绝类"错误 —— 不计失败、不触发复盘。
 *
 * 关键取舍：**超时不属于拒绝**。超时是真实执行失败（做法或环境有问题），
 * 正是复盘该看的；AGH 的清单里也没有它。
 * "token" 刻意列入：上下文/长度预算类错误（maximum context length …
 * tokens）是预算错误，不是教训来源。
 */
const REFUSAL_RE =
  /(审批|拒绝|未授权|无权限|权限不足|permission\s?denied|not\s+allowed|unauthorized|forbidden|access\s+denied|凭据|密钥|credential|api[-\s]?key|预算|budget|token|已中止|被中止|用户取消|已取消|aborted|cancel(?:led|ed)?|暂停|paused)/i;

/** 拒绝类判定。空串按拒绝处理（没有可归因的报错，复盘无从下手）。 */
export function isRefusalError(reason: unknown): boolean {
  const s = String(reason ?? "").trim();
  if (!s) return true;
  return REFUSAL_RE.test(s);
}

/**
 * 归一化报错文本 → 指纹。
 *
 * 顺序敏感：路径（含 Windows 盘符与 ~/）→ ISO 时间戳 → UUID →
 * 长 hex → 裸数字 → 空白折叠 + 小写 → 截断。先吃掉结构化的长串，
 * 裸数字规则才不会把 "2026-12-19" 拆成三段 <n>（拆了也能对上，
 * 但指纹可读性差、且跨行同错更长）。
 *
 * @returns 空串表示没有可归一的内容（纯数字/纯路径的报错等于没有信息）。
 */
export function normalizeErrorFingerprint(raw: unknown): string {
  let s = String(raw ?? "");
  // 绝对路径 / Windows 路径 / ~/ 开头：到空白或常见右边界为止
  s = s.replace(/(?:[A-Za-z]:)?(?:[/\\])[^"'`\s:：,，)）\]}）]+/g, " <path> ");
  // ISO 时间戳与日期（2026-12-19T18:00:01Z / 2026-12-19）
  s = s.replace(/\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?/g, " <time> ");
  // UUID
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, " <uuid> ");
  // 长 hex（哈希、地址、trace id）：≥8 位
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, " <hex> ");
  // 数字（含单位后缀）：120s / 300s 是同一个"超时"错误，只是时长不同。
  // 先带单位后缀整体替换，再兜底裸数字 —— 端口、PID、行号、HTTP 状态码……
  s = s.replace(/\b\d+(?:ms|s|m|h|d|w|kb|mb|gb|k|b)?\b/gi, " <n> ");
  s = s.replace(/\s+/g, " ").trim().toLowerCase();
  const out = s.slice(0, 160);
  /**
   * 纯占位指纹 = 没有可归因的信息（报错只有一个路径或一个数字）。
   * 它能"对上"纯粹因为信息量为零 —— 两次不同的失败都会被误判成同错。
   * 没有词就没有根因可复盘，返回空串让观察器跳过。
   */
  if (!out.replace(/<(?:path|n|hex|uuid|time)>\s?/g, "").trim()) return "";
  return out;
}

/** 一次触发带回的信息。reason 取最新一次的原文（复盘证据要最近的）。 */
export interface RepeatFailureCandidate {
  tool: string;
  reason: string;
  fingerprint: string;
  /** 该指纹在本会话的累计失败次数（触发时 = 阈值）。 */
  count: number;
}

/**
 * 每会话一个实例（PiRuntime 按 sessionId 构造，实例字段即会话作用域）。
 * 全内存状态，不落盘 —— 会话重启后从零计数，与"本会话内同错两次"语义一致。
 */
export class RepeatFailureDetector {
  private counts = new Map<string, number>();
  private fired = new Set<string>();

  /**
   * 记录一次真实执行失败。
   *
   * @returns 触发时返回候选；不触发（拒绝类 / 指纹为空 / 未达阈值 / 已触发过）返回 null。
   */
  observe(tool: unknown, reason: unknown): RepeatFailureCandidate | null {
    const t = String(tool ?? "").trim();
    const r = String(reason ?? "");
    if (!t || isRefusalError(r)) return null;
    const fp = normalizeErrorFingerprint(r);
    if (!fp) return null;
    const key = `${t}\n${fp}`;
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    if (n < REPEAT_FAILURE_THRESHOLD) return null;
    if (this.fired.has(key)) return null;
    this.fired.add(key);
    return { tool: t, reason: r.slice(0, REASON_SNAPSHOT_CHARS), fingerprint: fp, count: n };
  }

  /** 清空（换会话 / 测试）。 */
  reset(): void {
    this.counts.clear();
    this.fired.clear();
  }
}
