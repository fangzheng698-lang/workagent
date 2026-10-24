/**
 * 编辑块聚合 —— 纯函数，把 blocks 序列切成"单块 / 编辑组"。
 *
 * ## 为什么单独一个文件
 *
 * 门禁必须能**直接 import 真代码**验证分组逻辑（而不是手抄判据）。
 * 渲染器代码 vite 打包后不可单独 import，但纯 TS 模块可以用 esbuild
 * 单文件转译后加载 —— 前提是它**零依赖、无 JSX**。所以聚合逻辑住在
 * 这里，ChatPage 只负责渲染。
 */
import type { ChatBlock } from "./usePiRuntime";

/** 编辑/写入类工具 —— 聚合卡的成员。read/bash 等不参与。 */
export const EDIT_TOOLS = new Set(["edit", "write"]);

export type GroupedBlocks =
  | { key: string; group: ChatBlock[] }
  | { key: string; block: ChatBlock };

/**
 * 把 blocks 切成"单块"与"编辑组"的序列。
 *
 * ## 为什么只聚合**连续**的编辑
 *
 * WorkBuddy 的聚合卡对应"一轮里改了同一批文件"的突发段 ——
 * 中间只要插进别的东西（答复文本、read、bash），叙事就变了，
 * 强行聚合反而把因果顺序藏起来。规则很简单：
 * **相邻**的 edit/write ≥2 个才成组，其余一律保持单行。
 */
export function groupEditBlocks(blocks: ChatBlock[]): GroupedBlocks[] {
  const out: GroupedBlocks[] = [];
  let buf: ChatBlock[] = [];
  const flush = () => {
    if (buf.length >= 2) out.push({ key: `grp-${buf[0].id}`, group: buf });
    else buf.forEach((b) => out.push({ key: b.id, block: b }));
    buf = [];
  };
  for (const b of blocks) {
    const isEdit = b.kind === "tool" && b.call != null && EDIT_TOOLS.has(b.call.tool);
    if (isEdit) buf.push(b);
    else {
      flush();
      out.push({ key: b.id, block: b });
    }
  }
  flush();
  return out;
}

/** 从 edit/write 的参数里取文件名（参数可能是路径或带其他字段的 JSON）。 */
export function shortFile(arg: string): string {
  const m = arg.match(/[\w./~-]+\.\w+/);
  return m ? (m[0].split("/").pop() ?? m[0]) : arg.slice(0, 24) || "—";
}
