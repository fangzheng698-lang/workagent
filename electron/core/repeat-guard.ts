/**
 * 同样的工具、同样的参数连续失败三次，就停下来问。
 *
 * 成功一次即清零。参数变了也清零。
 * 不猜模型意图，只比较这一轮里已经发生的失败。
 */

export interface RepeatCall {
  tool: string;
  args: string;
  failed: boolean;
}

export interface RepeatVerdict {
  stop: boolean;
  count: number;
  reason: string;
}

export function repeatFailure(calls: readonly RepeatCall[], limit = 3): RepeatVerdict {
  const last = calls[calls.length - 1];
  if (!last) return { stop: false, count: 0, reason: "" };
  let count = 0;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call.tool !== last.tool || call.args !== last.args) break;
    if (!call.failed) break;
    count += 1;
  }
  if (count < limit) return { stop: false, count, reason: "" };
  return {
    stop: true,
    count,
    reason: `同一调用已连续失败 ${count} 次。停止继续重试，请换参数、换做法，或等用户确认。`,
  };
}
