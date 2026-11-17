/**
 * 轮次尾部诊断条的停留时长。纯函数，零依赖，门禁直接 import。
 *
 * 完成度检查、隔离审计贴在答案和输入框之间。它们是「这次可能要留意」，
 * 不是对话内容：看完就该让位，不能一直占着主区（用户反馈：没必要一直留着）。
 *
 * 比审批旁注的 10 秒长：那一行灰字扫一眼就够；这两条带可展开的证据，
 * 需要留出读完标题、点开看几项的时间。3 分钟够读完，再长就开始被当成
 * 对话的一部分。
 *
 * 只作用于本次挂载。切会话组件卸载，定时器一起清掉；历史回填不带这两条
 * （它们来自当轮事件，不进会话文件），所以不存在「翻旧记录也消失」的问题。
 */
export const DIAGNOSTIC_NOTE_MS = 3 * 60 * 1000;

export interface DiagnosticStamp {
  /** 这次展示从什么时候开始计。内容没变就沿用，变了就重置。 */
  at: number;
}

/**
 * 内容指纹。同一轮里事件可能重发（内容不变），指纹相同就不能把已经走掉的
 * 时间重置 —— 否则一条条永远差几秒到点，等于没设限时。
 */
export function diagnosticFingerprint(parts: Array<string | number | null | undefined>): string {
  return parts.map((p) => String(p ?? "")).join("\u0001");
}

/**
 * 到点了没有。
 *
 * `now < shownAt` 视为还没到：时钟回拨不能把一条刚出现的提示立刻收掉。
 * 非有限时间一律当「还在」，避免 NaN 比较把条永久藏起来或永久留下。
 */
export function diagnosticExpired(shownAt: number, now: number, ttl = DIAGNOSTIC_NOTE_MS): boolean {
  if (!Number.isFinite(shownAt) || !Number.isFinite(now) || !Number.isFinite(ttl) || ttl < 0) return false;
  if (now < shownAt) return false;
  return now - shownAt >= ttl;
}
