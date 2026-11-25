/**
 * 一轮对话里真正写出的文件。
 *
 * 只认工具证据：写工具的路径字段、结果里的绝对路径、以及命令工作目录下
 * 带扩展名的相对路径。不从正文猜文件名——正文里随口提到的路径不是产出。
 *
 * 读过的文件、工具自己的缓存、没有扩展名的目录名都不进这份清单。
 * 清单给对话里的可点附件用：点名字在右侧打开，点文件夹在访达里定位。
 */
import {
  absoluteOutputPath,
  commandCwd,
  externalTouchedPaths,
  isWriteTool,
  touchedPaths,
  type TouchSource,
} from "./session-files";

export interface DeliverableSource extends TouchSource {
  /** 工具块上已经解析出的目标文件。有它就优先，不再从参数里猜。 */
  file?: string;
  phase?: string;
}

export interface Deliverable {
  /** 绝对路径。右侧预览和访达定位都用它。 */
  path: string;
  name: string;
}

const NOISE_DIRS = [
  "/.git/", "/.github/", "/node_modules/", "/.venv/", "/site-packages/",
  "/.pytest_cache/", "/.ruff_cache/", "/.pi/", "/Library/",
];

/** 用户拿走的成品格式。拆解产物、源码、数据中间文件都不在其中。 */
const FINAL_EXT = /\.(?:docx?|docm|odt|rtf|xlsx?|xlsm|ods|pptx?|ppsx|odp|pdf|html?|md|txt|csv|png|jpe?g|gif|webp)$/i;
/** 有这些格式时，md/txt/csv 多半是研究者笔记，不再单独挂到答案下。 */
const PRIMARY_EXT = /\.(?:docx?|docm|odt|rtf|xlsx?|xlsm|ods|pptx?|ppsx|odp|pdf|html?|png|jpe?g|gif|webp)$/i;
/** 工具日志、模板、按序号切出来的切片，都是过程文件。 */
const PROCESS_NAME = /^(?:pi-(?:bash|edit|write|read|tool)[_-]|tpl[_-]|(?:image|img|slide|page|theme|layout|master|media|chart|fig)[\s_-]?\d+)/i;

/** 工具缓存、依赖目录、以及命令碎片，都不是这次任务的产出。 */
export function isDeliverableNoise(abs: string): boolean {
  const value = abs.replace(/\\/g, "/");
  if (NOISE_DIRS.some((part) => value.includes(part))) return true;
  const base = value.split("/").pop() ?? "";
  if (!base || base.startsWith(".")) return true;
  if (base === "*" || !base.includes(".")) return true;
  return false;
}

/** 这个文件能不能当交付卡展示。只按名字判断，不改变右侧文件夹里的真实文件。 */
export function isFinalDeliverable(name: string): boolean {
  return FINAL_EXT.test(name) && !PROCESS_NAME.test(name);
}

/**
 * 从一轮工具记录里抽出可打开的文件。
 *
 * 还在跑、或已经失败的调用不算：文件可能没落盘，点开只会是空预览。
 * 同一路径只留一次，后出现的覆盖先出现的名字（路径相同名字也相同）。
 *
 * 答案区只放最终交付：正文点过名的文件优先（仍然要有工具证据），
 * 否则只留成品格式；拆解 XML、模板、日志之类仍留在工作目录里可见。
 */
export function deliverablesFrom(
  sources: DeliverableSource[],
  workspace: string,
  answerText = "",
): Deliverable[] {
  const named = new Map<string, string>();
  const root = workspace.replace(/\/+$/, "");
  const add = (abs: string | null) => {
    if (!abs || isDeliverableNoise(abs)) return;
    const base = abs.split("/").pop() || "";
    named.set(abs, base);
  };
  for (const source of sources) {
    if (source.phase === "running" || source.phase === "error") continue;
    if (!isWriteTool(source.tool)) continue;
    if (source.file) {
      add(absoluteOutputPath(source.file, root, commandCwd(source.arg)));
    }
    const touch: TouchSource = { tool: source.tool, arg: source.arg, result: source.result, text: source.text };
    const cwd = commandCwd(source.arg);
    for (const rel of touchedPaths([touch], root)) add(absoluteOutputPath(rel, root, cwd));
    for (const abs of externalTouchedPaths([touch], root)) add(absoluteOutputPath(abs, root, cwd));
  }
  const candidates = [...named.entries()]
    .map(([path, name]) => ({ path, name }))
    .filter((f) => isFinalDeliverable(f.name));

  // 正文明确点名的文件，才是这次真正交到用户手里的东西。
  const answer = answerText.toLowerCase();
  const declared = answer
    ? candidates.filter((f) => answer.includes(f.name.toLowerCase()))
    : [];
  if (declared.length > 0) {
    const declaredPrimary = declared.filter((f) => PRIMARY_EXT.test(f.name));
    if (declaredPrimary.length > 0) return declaredPrimary;
    // 有成品却只点名了说明文档时，说明文档不算交付，继续走下面的收敛。
    if (!candidates.some((f) => PRIMARY_EXT.test(f.name))) return declared;
  }

  // 没点名时按格式收敛：有成品就别再把说明性 md/txt 挂成一排。
  const primary = candidates.filter((f) => PRIMARY_EXT.test(f.name));
  return primary.length > 0 ? primary : candidates;
}
