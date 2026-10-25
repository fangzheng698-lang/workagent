/**
 * 对话展示密度 —— 纯逻辑，决定「一轮的过程怎么铺」。
 *
 * ## 为什么需要三档而不是一个开关
 *
 * 不同任务对"过程"的需求完全不同：
 *
 *   · 让它改个 bug → 想知道它读了哪些文件、跑了什么命令（**命令优先**）
 *   · 只想看结果  → 过程整体折起来，展开时也别分那么多层（**全折叠**）
 *   · 排查疑难     → 连思考一起平铺看（**平铺**）
 *
 * 一个"折叠/展开"开关不能同时满足这三种，用户只能被迫接受其中一种。
 *
 * ## 三档的语义（对齐 pi-desktop 的 `transcriptDisplayMode`）
 *
 * | 模式 | 外层折叠 | 内层分组 | 命令 |
 * |---|---|---|---|
 * | `flat` 平铺 | 有 | **无** | 与工具同列 |
 * | `command-first` 命令优先 | 有 | 有 | **提到外层单独成行** |
 * | `fully-folded` 全折叠 | 有 | 有 | 留在组内 |
 *
 * 关键不变量：**三档都恰好只有一个外层折叠体**。差别只在内层怎么组织 ——
 * 这保证"不管选哪档，一轮都能一次收起"。
 *
 * 默认 `fully-folded`：桌面版一轮动辄 20 次调用，先把答案露出来最重要。
 */
import type { ChatBlock } from "./usePiRuntime";
import { EDIT_TOOLS } from "./edit-group";

export type TranscriptDensity = "flat" | "command-first" | "fully-folded";

export const DEFAULT_DENSITY: TranscriptDensity = "fully-folded";

/** 设置项展示用的元数据。 */
export const DENSITY_META: Array<{
  id: TranscriptDensity;
  label: string;
  hint: string;
}> = [
  {
    id: "fully-folded",
    label: "全折叠",
    hint: "过程收成一组，点开才看到细节。一轮很长时最省版面",
  },
  {
    id: "command-first",
    label: "命令优先",
    hint: "shell 命令提到外层单独成行，其余过程仍成组。排查构建/测试失败时最顺手",
  },
  {
    id: "flat",
    label: "平铺",
    hint: "不做内层分组，思考、工具、命令按顺序平铺。想看完整脉络时用",
  },
];

/**
 * 归一化任意输入到合法模式。
 *
 * 为什么必须归一：这个值会持久化到设置文件。用户手改配置文件、或者
 * 旧版本写过别的值（历史上有 `keepCommandsExpanded` 这种布尔），
 * 读到脏值时不能让整个对话渲染崩掉 —— 回退到默认，不报错。
 */
export function normalizeDensity(value: unknown): TranscriptDensity {
  if (value === "flat" || value === "command-first" || value === "fully-folded") {
    return value;
  }
  return DEFAULT_DENSITY;
}

/** 某一档是否渲染内层分组。`flat` 不分组。 */
export function usesInnerGroups(mode: TranscriptDensity): boolean {
  return mode !== "flat";
}

/**
 * 某一档是否把 shell 命令提到外层。
 *
 * 只有 `command-first` 这么做。`fully-folded` 里命令留在组内 ——
 * 那样"这一组做了什么"读起来是连续的，不会被打断。
 */
export function liftsCommands(mode: TranscriptDensity): boolean {
  return mode === "command-first";
}

/** 命令类工具名（决定谁算"命令"）。 */
const RUN_TOOLS = new Set(["bash", "powershell", "shell"]);

export function isRunTool(toolName: string): boolean {
  return RUN_TOOLS.has(toolName);
}

/**
 * 一个过程块在给定模式下是否**脱离内层分组**单独成行。
 *
 * 目前只有 `command-first` 下的 shell 命令需要这样。
 */
export function shouldDetach(mode: TranscriptDensity, toolName: string | undefined): boolean {
  if (!liftsCommands(mode)) return false;
  return Boolean(toolName && isRunTool(toolName));
}

/* ─────────────────── 渲染计划 ─────────────────── */

/**
 * 过程块的一个渲染单元。
 *
 * 三种形态：
 *   · `detached-run` 命令单独成行（仅 command-first）
 *   · `edit-group`  连续 edit/write 聚合成一张卡（flat 模式不产生）
 *   · `single`      其余单块
 */
export type DensityItem =
  | { kind: "detached-run"; key: string; block: ChatBlock }
  | { kind: "edit-group"; key: string; group: ChatBlock[] }
  | { kind: "single"; key: string; block: ChatBlock };

/**
 * 把一轮的过程块排成渲染计划。
 *
 * ## 为什么要"计划"而不是直接改 JSX
 *
 * 三档 × （是否命令 × 是否连续编辑）会产生六种组合。写成嵌套三元
 * 在 JSX 里几乎无法 review，而这段逻辑又必须能被门禁直接验证
 * （纯函数、无 JSX）。所以先算出有序的计划，渲染层只做 switch。
 *
 * ## 各档的具体规则
 *
 * - `flat`：原序，**不聚合**。用户选平铺就是想看完整脉络，
 *   把 10 次 edit 折成一张卡等于又藏起来了。
 * - `command-first`：命令（bash/powershell/shell）单独成行；
 *   其余连续 edit 仍聚合成组。命令插在它原本的位置上 —— 顺序是叙事。
 * - `fully-folded`：全部按连续 edit 聚合，命令留在组内。
 *
 * ## 一个不变量
 *
 * 不管哪一档，**输出顺序必须与输入顺序一致**（聚合不改变先后）。
 * 否则"先想了什么、再查了什么、然后说了什么"这个因果链会断。
 */
export function planDensityGroups(
  body: ChatBlock[],
  mode: TranscriptDensity,
): DensityItem[] {
  const m = normalizeDensity(mode);

  /* flat：完全平铺，不聚合 */
  if (!usesInnerGroups(m)) {
    return body.map((b) => ({ kind: "single" as const, key: b.id, block: b }));
  }

  const out: DensityItem[] = [];
  let buf: ChatBlock[] = [];

  const flush = () => {
    if (buf.length >= 2) {
      out.push({ kind: "edit-group", key: `grp-${buf[0].id}`, group: buf });
    } else {
      buf.forEach((b) => out.push({ kind: "single", key: b.id, block: b }));
    }
    buf = [];
  };

  for (const b of body) {
    /* command-first：命令打断当前聚合，自己单独成行 */
    const toolName = b.kind === "tool" ? b.call?.tool : undefined;
    if (shouldDetach(m, toolName)) {
      flush();
      out.push({ kind: "detached-run", key: `run-${b.id}`, block: b });
      continue;
    }

    const isEdit = b.kind === "tool" && b.call != null && EDIT_TOOLS.has(b.call.tool);
    if (isEdit) {
      buf.push(b);
    } else {
      flush();
      out.push({ kind: "single", key: b.id, block: b });
    }
  }
  flush();
  return out;
}
