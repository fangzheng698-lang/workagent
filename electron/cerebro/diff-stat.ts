/**
 * 工具结果的 diff 统计 —— 纯函数、零依赖（不 import electron）。
 *
 * ## 为什么单独一个文件
 *
 * 它要从 pi-runtime.ts 里被**两处**使用：运行时事件（主进程）和
 * 门禁脚本（纯 Node import 编译产物）。pi-runtime 顶层 import 了
 * `electron`，纯 Node 环境下整个模块加载失败 —— 门禁必须能直接
 * import 真代码（而不是手抄判据），所以它必须住在无依赖的文件里。
 *
 * ## 统计口径（与 git 一致）
 *
 * SDK 的 edit/write 把「展示用 diff」放在 `result.details.diff`
 * （EditToolDetails，见 pi-coding-agent/core/tools/edit.d.ts）。
 * 新增行 = `+` 开头且不是 `+++` 头；删除行 = `-` 开头且不是 `---` 头。
 *
 * 找不到 diff（read / bash 等工具、或 SDK 改了结构）返回 undefined ——
 * 静默降级成"没有统计"，绝不能为了统计去猜或编。
 */
export interface DiffStat {
  added: number;
  removed: number;
}

export function extractDiffStat(result: unknown): DiffStat | undefined {
  if (!result || typeof result !== "object") return undefined;
  const o = result as Record<string, unknown>;
  const details = (o.details ?? (o.result as Record<string, unknown> | undefined)?.details) as
    | Record<string, unknown>
    | undefined;
  const diff = details?.diff;
  if (typeof diff !== "string" || !diff) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  if (added === 0 && removed === 0) return undefined;
  return { added, removed };
}
