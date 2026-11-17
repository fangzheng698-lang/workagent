/**
 * 右侧文件页用的纯逻辑。
 *
 * 文件树来自主进程的真实扫描。这里只做两件事：
 *   · 把本轮工具调用里出现的路径标成「本轮改过」
 *   · 把绝对路径收成会话目录内的相对路径，避免右侧露出一整条本机路径
 *
 * 不从正文猜文件名。没有工具证据的文件就只是目录里的普通文件。
 */

export interface TouchSource {
  tool: string;
  arg?: string;
  result?: string;
  text?: string;
}

const WRITE_TOOLS = new Set([
  "write", "edit", "bash", "apply_patch", "multi_edit",
]);

/** 工具参数和结果里常见的路径字段。只认这些，不把任意字符串当路径。 */
const PATH_FIELDS = ["path", "file_path", "filePath", "target", "filename"];

export function isWriteTool(tool: string): boolean {
  return WRITE_TOOLS.has(tool.trim().toLowerCase());
}

/** 把绝对路径收成相对会话目录的路径。会话外的路径不进这个列表。 */
export function relativeToWorkspace(raw: string, workspace: string): string | null {
  const value = raw.trim().replace(/\\/g, "/");
  const root = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!value || value.includes("\0")) return null;
  const cleaned = value.replace(/^\.\/+/, "").replace(/^\/+/, "");
  if (!root) return cleaned && !cleaned.startsWith("../") ? cleaned : null;
  if (value === root) return "";
  if (value.startsWith(`${root}/`)) {
    const rel = value.slice(root.length + 1);
    return rel.startsWith("../") ? null : rel;
  }
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return null;
  return cleaned.startsWith("../") ? null : cleaned;
}

function addPath(out: Set<string>, raw: unknown, workspace: string): void {
  if (typeof raw !== "string") return;
  const rel = relativeToWorkspace(raw, workspace);
  if (rel) out.add(rel);
}

function addLoosePath(out: Set<string>, raw: string, workspace: string): void {
  for (const match of raw.matchAll(/(?:^|[\s"'`])((?:[A-Za-z]:)?(?:\/|\.\/)[^\s"'`,;，。]+|[A-Za-z0-9_.:-]+(?:\/[A-Za-z0-9_.:-]+)+)/g)) {
    addPath(out, match[1], workspace);
  }
}

function walk(value: unknown, workspace: string, out: Set<string>, depth: number): void {
  if (depth > 4 || value == null) return;
    if (typeof value === "string") {
    addLoosePath(out, value, workspace);
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        walk(JSON.parse(trimmed), workspace, out, depth + 1);
      } catch {
        /* 不是 JSON 就不猜 */
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, workspace, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (PATH_FIELDS.includes(key)) addPath(out, child, workspace);
    else walk(child, workspace, out, depth + 1);
  }
}

/**
 * 这次对话实际打开过、但不在会话目录里的绝对路径。
 *
 * 关联目录（桌面仓库）和审批后的会话外读写都走真实绝对路径，
 * 不会被写进会话工作区。右侧如果只扫会话目录，这些文件就会消失。
 * 这里只认工具参数和结果里出现过的路径，不从正文猜。
 */
const DELIVERABLE = /\.(?:docx|doc|xlsx|xls|pptx|ppt|pdf|html|htm|md|txt|csv)$/i;
const TOOL_NOISE = [
  "/.pi/", "/Library/", "/node_modules/", "/.venv/", "/site-packages/",
];

export function externalTouchedPaths(sources: TouchSource[], workspace: string): string[] {
  const out = new Set<string>();
  for (const source of sources) {
    walkAbsolute(source.arg, workspace, out, 0);
    walkAbsolute(source.result, workspace, out, 0);
    walkAbsolute(source.text, workspace, out, 0);
  }
  return [...out].filter((p) => !isToolNoise(p)).sort();
}

function isToolNoise(abs: string): boolean {
  if (TOOL_NOISE.some((part) => abs.includes(part))) return true;
  if (abs === "/tmp" || abs.startsWith("/tmp/")) return true;
  return false;
}

/**
 * 右侧只留最终文件所在的文件夹。
 *
 * 工具路径、临时目录、以及更短的父目录（`/Users/qz/Desktop`）都不算产出。
 * 交付文件（docx/pdf 等）的父目录优先；没有交付文件时，才用打开过的目录。
 *
 * 同一棵树里只留最外层：兄弟文件夹（`Desktop/a` 与 `Desktop/b`）属于不同产出，
 * 各自保留；父目录已经被别的产出占住时，子目录不再重复出现。
 */
export function externalRoots(paths: string[]): string[] {
  const clean = paths.filter((p) => !isToolNoise(p));
  const deliveries = clean.filter((p) => DELIVERABLE.test(p.split("/").pop() ?? ""));
  const seeds = deliveries.length > 0
    ? deliveries.map((file) => file.split("/").slice(0, -1).join("/"))
    : clean.map((item) => (/\/[^/]*\.[^/]+$/.test(item) ? item.split("/").slice(0, -1).join("/") : item));
  const unique = [...new Set(seeds.filter(Boolean))];
  const kept: string[] = [];
  const covered = (item: string) =>
    kept.some((root) => item === root || item.startsWith(`${root}/`));
  // 浅的先进：只有祖先目录才能覆盖后代，后代反过来不能吞掉祖先。
  for (const item of unique.sort((a, b) => depthOf(a) - depthOf(b))) {
    if (!covered(item)) kept.push(item);
  }
  return kept.sort();
}

function depthOf(abs: string): number {
  return abs.split("/").filter(Boolean).length;
}

/** 路径列表按最外层压缩。展示用，不改变「改过几个路径」的统计。 */
export function collapsePaths(paths: string[]): string[] {
  const unique = [...new Set(paths.filter(Boolean))];
  const kept: string[] = [];
  for (const item of unique.sort((a, b) => depthOf(a) - depthOf(b))) {
    if (!kept.some((root) => item === root || item.startsWith(`${root}/`))) kept.push(item);
  }
  return kept.sort();
}

function walkAbsolute(value: unknown, workspace: string, out: Set<string>, depth: number): void {
  if (depth > 4 || value == null) return;
  if (typeof value === "string") {
    addAbsolute(out, value, workspace);
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        walkAbsolute(JSON.parse(trimmed), workspace, out, depth + 1);
      } catch {
        /* 不是 JSON 就不猜 */
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkAbsolute(item, workspace, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const child of Object.values(value as Record<string, unknown>)) {
    walkAbsolute(child, workspace, out, depth + 1);
  }
}

function addAbsolute(out: Set<string>, raw: string, workspace: string): void {
  const root = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  for (const match of raw.matchAll(/(?:^|[\s"'`=])(\/(?:Users|home|opt|tmp|var\/folders)\/[^\s"'`,;，。|&]+)/g)) {
    const value = match[1].replace(/\\/g, "/").replace(/[)）]+$/, "").replace(/\/+$/, "");
    if (!value || value.includes("\0") || value.includes("..")) continue;
    if (root && (value === root || value.startsWith(`${root}/`))) continue;
    out.add(value);
  }
}

/**
 * bash 里的工作目录。
 *
 * 相对路径不能一律拼到会话目录。命令先 `cd` 到桌面项目时，
 * `scripts/supervisor.py` 在那个项目里，不在会话目录里。
 */
export function commandCwd(arg?: string): string {
  if (!arg) return "";
  let text = arg;
  try {
    const parsed = JSON.parse(arg) as { command?: unknown; cwd?: unknown };
    if (typeof parsed.cwd === "string" && parsed.cwd.startsWith("/")) {
      return parsed.cwd.replace(/\/+$/, "");
    }
    if (typeof parsed.command === "string") text = parsed.command;
  } catch {
    /* 不是 JSON，就在原文里找 cd */
  }
  const match = text.match(/(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|(\/[^\s;|&]+))/);
  return (match?.[1] || match?.[2] || match?.[3] || "").replace(/\/+$/, "");
}

/**
 * 侧栏要点开的文件必须是绝对路径。
 *
 * 有命令工作目录时，相对路径拼到那里；否则才拼会话目录。
 * 没有扩展名的目录名不是可预览文件。
 */
export function absoluteOutputPath(raw: string, workspace: string, cwd = ""): string | null {
  const value = raw.trim().replace(/\\/g, "/");
  if (!value || value === "." || value === "*" || value.endsWith("/")) return null;
  const base = value.split("/").pop() || "";
  if (!base || base === "*" || base.startsWith(".") || !/[.]/.test(base)) return null;
  if (value.startsWith("/")) return value;
  const root = (cwd || workspace).replace(/\/+$/, "");
  if (!root) return null;
  return `${root}/${value.replace(/^\.\//, "")}`;
}

/** 本轮写过或改过的相对路径。读文件不算。 */
export function touchedPaths(sources: TouchSource[], workspace: string): string[] {
  const out = new Set<string>();
  for (const source of sources) {
    if (!isWriteTool(source.tool)) continue;
    walk(source.arg, workspace, out, 0);
    walk(source.result, workspace, out, 0);
    walk(source.text, workspace, out, 0);
  }
  return [...out].sort();
}

export interface FlatFile {
  path: string;
  kind: "dir" | "file";
  depth: number;
}

/** 深度优先展开，目录在前。只用于右侧窄栏，不替代完整工作区页。 */
export interface TreeNode {
  name: string;
  kind: "dir" | "file";
  children?: TreeNode[];
}

export function flattenTree(
  nodes: TreeNode[],
  parent = "",
  depth = 0,
): FlatFile[] {
  const out: FlatFile[] = [];
  for (const node of nodes) {
    const path = parent ? `${parent}/${node.name}` : node.name;
    out.push({ path, kind: node.kind, depth });
    if (node.kind === "dir" && node.children?.length) {
      out.push(...flattenTree(node.children, path, depth + 1));
    }
  }
  return out;
}

/**
 * 按展开状态出树。
 *
 * 文件夹默认收起：子项不进列表，点开才出现。搜索时忽略收起状态，
 * 否则藏在文件夹里的文件搜不到。
 */
export function visibleTree(
  nodes: TreeNode[],
  expanded: ReadonlySet<string>,
  query = "",
  parent = "",
  depth = 0,
): FlatFile[] {
  const q = query.trim().toLowerCase();
  const out: FlatFile[] = [];
  for (const node of nodes) {
    const path = parent ? `${parent}/${node.name}` : node.name;
    const kids = node.kind === "dir" ? visibleTree(node.children ?? [], expanded, query, path, depth + 1) : [];
    const selfHit = !q || node.name.toLowerCase().includes(q) || path.toLowerCase().includes(q);
    if (q) {
      if (!selfHit && kids.length === 0) continue;
      out.push({ path, kind: node.kind, depth });
      out.push(...kids);
      continue;
    }
    out.push({ path, kind: node.kind, depth });
    if (node.kind === "dir" && expanded.has(path)) out.push(...kids);
  }
  return out;
}
