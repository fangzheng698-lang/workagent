/**
 * 计划模式工具面收敛 —— 纯函数。
 *
 * ## 为什么 deny 不够，还要从工具面摘掉
 *
 * plan-only 档的策略是 `write: deny, exec: deny`：gateShell 会在执行前
 * 硬拦。但对模型来说 write/edit/bash/powershell **仍然可见** —— 它会
 * 继续尝试调用，每条都吃一个 deny，模型按 deny 理由换路，再多试几次，
 * 一轮里烧掉 3-5 次无效往返。Claude Code 的计划模式是**把写工具从
 * 工具清单里摘掉**（EnterPlanMode），模型从第一个 token 起就看不到写
 * 工具，自然直接规划 —— 一次浪费都没有。
 *
 * deny 是"执行层的底线"，摘面是"选择层的预防"。两层都要：摘面后
 * 即便模型幻觉出写工具名，deny 仍会拦。
 *
 * ## 摘什么、留什么
 *
 * 摘：写类（write/edit）与执行类（bash/powershell）。
 * 留：全部只读（read/ls/grep/find）、任务清单（task_list 是规划工具）、
 *     fetch/web_search（external=ask 仍走审批）、memory_search 等。
 * install_capability 会装技能/MCP（写盘），摘。
 */

/** 计划模式下必须从激活面摘掉的写/执行工具。 */
export const PLAN_MODE_REMOVED_TOOLS = new Set([
  "write",
  "edit",
  "bash",
  "powershell",
  "install_capability",
]);

/**
 * 判定当前策略是否构成"计划模式"。
 *
 * 用**策略**判定而不是另设一个 mode 字段：plan-only 预设的语义就是
 * write+exec 双 deny，不需要第三个开关。用户手写同样的策略也应享受
 * 同样的收敛 —— 判据是行为不是标签。
 */
export function isPlanLikePolicy(
  policy: { write: string; exec: string; read: string; external: string },
): boolean {
  return policy.write === "deny" && policy.exec === "deny";
}

/**
 * 从全部工具名里算出计划模式下的激活集合。
 *
 * 非 plan 模式返回原列表（residentToolNames 的结果原样透传），
 * plan 模式过滤掉写/执行工具。顺序保持不变（调用方依赖稳定顺序）。
 */
export function planToolSurface(
  allNames: string[],
  policy: { write: string; exec: string; read: string; external: string },
): string[] {
  if (!isPlanLikePolicy(policy)) return allNames;
  return allNames.filter((n) => !PLAN_MODE_REMOVED_TOOLS.has(n));
}
