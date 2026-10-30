/**
 * 会话列表的显示名。
 *
 * 新建会话的 id 形如 `task-1793286721176` 或 `{projectId}-task-1793286721176`。
 * 直接显示 id 时，同一天建的多个对话只剩一串无法分辨的随机字符。
 *
 * 这里取的是**创建时间**，不是目录 mtime：打开或写入旧对话会改 mtime，
 * 用它标注会让昨天的对话变成“今天”。id 里的时间戳在创建时写入，之后不变。
 */

const TASK_TS = /(?:^|-)task-(\d{13})$/;

export function conversationCreatedAt(id: string, now: number = Date.now()): Date | null {
  const m = TASK_TS.exec(String(id ?? "").trim());
  if (!m) return null;
  const ts = Number(m[1]);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  /** 明显不可能的时间不拿来冒充创建日，避免坏 id 显示成 1970 或未来日期。 */
  if (ts < Date.UTC(2020, 0, 1) || ts > now + 24 * 60 * 60 * 1000) return null;
  return d;
}

export function conversationDateLabel(id: string, now: number = Date.now()): string {
  const d = conversationCreatedAt(id, now);
  if (!d) return "";
  const today = new Date(now);
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const startThen = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startToday - startThen) / 86_400_000);
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  if (days > 1 && days < 7) return `${days}天前`;
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === today.getFullYear()
    ? `${month}-${day}`
    : `${d.getFullYear()}-${month}-${day}`;
}

export function conversationUpdatedLabel(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  void now;
  return `${y}/${m}/${day} ${hh}:${mm}:${ss}`;
}

/**
 * 悬停卡片只展示一句可读摘要。
 *
 * 最后一条回复可能是整张表格。原样放进卡片会变成又粗又大的一块，
 * 再拿去滚动会把界面拖死。
 */
export function conversationHoverSnippet(text: string, limit = 72): string {
  const clean = String(text ?? "")
    .replace(/\|/g, " ")
    .replace(/[-]{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit).trimEnd()}…`;
}

/** 侧栏标题：跟最后一条助手回复走。还没回复时用用户第一句，再没有才显示日期。 */
export function conversationListLabel(
  id: string,
  title?: string,
  now: number = Date.now(),
): string {
  const text = String(title ?? "").replace(/\s+/g, " ").trim();
  if (text) return text;
  const when = conversationDateLabel(id, now);
  return when ? `新建对话 · ${when}` : id;
}

export interface SidebarConv {
  id: string;
  title?: string;
  updatedAt: string;
  files: number;
  activity?: "running" | "confirming" | "done";
}

export type SidebarRow<T extends SidebarConv> =
  | { kind: "conv"; conv: T }
  | { kind: "empty-group"; when: string; count: number; convs: T[] };

/**
 * 侧栏不该把每一次「点了新建、一句话没说」都铺成一行。
 *
 * 同一天、没有用户消息的空会话收成一组。有标题的会话仍各自占一行。
 * 当前会话即使是空的也单独留下：人正在看的那一条不能藏进折叠里。
 * 只有 1 个空会话时不分组——分组是为了压重复，不是为了多一层点击。
 */
export function collapseEmptySidebarConvs<T extends SidebarConv>(
  convs: T[],
  opts: { activeId?: string; now?: number } = {},
): SidebarRow<T>[] {
  const now = opts.now ?? Date.now();
  const activeId = opts.activeId ?? "";
  const pending = new Map<string, T[]>();
  const take = (when: string): SidebarRow<T> | null => {
    const group = pending.get(when);
    if (!group || group.length === 0) return null;
    pending.delete(when);
    if (group.length === 1) return { kind: "conv", conv: group[0] };
    return { kind: "empty-group", when, count: group.length, convs: group };
  };
  const staged: Array<SidebarRow<T> | { kind: "hold"; when: string }> = [];
  for (const c of convs) {
    const titled = String(c.title ?? "").trim().length > 0;
    const when = conversationDateLabel(c.id, now) || "更早";
    if (titled || c.id === activeId || c.activity === "running" || c.activity === "confirming") {
      staged.push({ kind: "conv", conv: c });
      continue;
    }
    const group = pending.get(when) ?? [];
    group.push(c);
    pending.set(when, group);
    if (group.length === 1) staged.push({ kind: "hold", when });
  }
  return staged.flatMap((row) => {
    if (row.kind !== "hold") return [row];
    const taken = take(row.when);
    return taken ? [taken] : [];
  });
}
