/**
 * 从工具结果里**取出并裁剪** diff 文本 —— 纯函数、零依赖。
 *
 * ## 为什么单独一个文件
 *
 * 它要从 `pi-runtime.ts` 里使用，同时**门禁要能直接 import** 验证。
 * pi-runtime 顶层 import 了 `electron`，纯 Node 环境加载失败 ——
 * 所以必须住在无依赖的文件里（与 `diff-stat.ts` 同样的理由）。
 *
 * ## 这里只做"取 + 裁"，不做解析
 *
 * 解析（按 hunk 分段、分类增删行）属于**渲染层**的事，住在
 * `src/diff-parse.ts`。两边编译单元隔离（`tsconfig.electron.json` 的
 * rootDir 是 `electron/`，不能引 `../src`），所以刻意分工：
 *
 *   · 主进程：从 SDK 结果里取 diff、按行数上限裁剪、跨 IPC 传给前端
 *   · 前端：把收到的文本解析成 hunk / 增删行并渲染
 *
 * 职责不重叠，就不会出现"两份实现算出不同结果"的问题。
 */

/**
 * 默认最多传多少行 diff。
 *
 * ## 为什么必须设上限
 *
 * 事件要跨进程序列化（structured clone）。几万行 diff 会在主进程和
 * 渲染进程各占一份内存，还会卡住事件队列 —— 而用户不会读那几万行。
 *
 * 500 行足够覆盖绝大多数人工修改；超出部分由 UI 注明"还有 N 行未显示"。
 */
export const MAX_DIFF_LINES = 500;

/**
 * 从工具结果里取出 diff 文本，并按上限裁剪。
 *
 * ## 为什么用「取前 N 行」而不是"只给统计"
 *
 * 前 N 行通常已经覆盖了第一处（往往也是主要那处）改动。剩下的明确
 * 告知还有多少，用户可以自己去文件里看。这比只给 `+N −M` 强得多，
 * 又不会把 IPC 拖死。
 *
 * 取不到 diff（read / bash 等工具，或 SDK 改了结构）返回 undefined ——
 * 静默降级成"没有改动可看"，不猜、不编。
 */
export function extractDiff(
  result: unknown,
  maxLines = MAX_DIFF_LINES,
): { diff: string; truncated: boolean; totalLines: number } | undefined {
  if (!result || typeof result !== "object") return undefined;
  const o = result as Record<string, unknown>;
  const details = (o.details ?? (o.result as Record<string, unknown> | undefined)?.details) as
    | Record<string, unknown>
    | undefined;
  const raw = details?.diff;
  if (typeof raw !== "string" || !raw.trim()) return undefined;

  const lines = raw.split("\n");
  if (lines.length <= maxLines) {
    return { diff: raw, truncated: false, totalLines: lines.length };
  }
  return {
    diff: lines.slice(0, maxLines).join("\n"),
    truncated: true,
    totalLines: lines.length,
  };
}
