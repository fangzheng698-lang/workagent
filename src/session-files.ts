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
