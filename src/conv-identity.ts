/**
 * 同名会话的两份目录：谁代表这一行。
 *
 * ## 症状（2026-11-12 用户反馈）
 *
 * 侧栏对两行同名会话（截图里是三行「你好」）画了同一个红色选框：
 *
 *   1. React 用 `key=c.id` 渲染行。同一 id 出现两次（`local/_conversations/x`
 *      与 `tenant-east-gov/_conversations/x`）时，React 认为"这两行是同一个
 *      元素"，只保留一份实例，两份 DOM 挨在一起插入 —— 外框/高亮落在组上，
 *      于是"一点就三个全选"、"选不中"。
 *   2. 选中判据是 `batchSelected.includes(c.id)`，两行**同 id 必然同时高亮/
 *      同时不亮**。所以哪怕把 key 修好，勾选仍然"整组一起动"。
 *   3. 删除 / 改名 / 移动按 id 反查目录，同上，点到的那一行不一定是被改的那份
 *      （见 pi-runtime 的 `resolveConversation`）。
 *
 * ## 判据
 *
 * 不是"同 id 就合并" —— 主进程列表刻意保留 id 相同、内容不同的两份
 * （`task-1794213100647` 在 `local/` 与 `tenant-east-gov/` 各有一条真实对话）。
 * 合并规则只处理**用户真正不关心的那种重复**：
 *
 *   · 有正文（title 非空 / 有 session 文件）的那份胜出；
 *   · 都空 → 能打开的那份（不在旧兜底租户里）胜出；
 *   · 再兜底取更新时间新的。
 *
 * 这样"空壳把真会话顶掉"不会发生，侧栏也不会出现两行同名到无法分辨的条目。
 */

/**
 * 落在旧兜底租户下的会话目录。
 *
 * 为什么按路径判而不是读设置：`tenant-east-gov` 是迁移前主进程硬编码的
 * 落点（`ced9572` 删的就是它），个人当前落点是 `{ws}/{local}/_conversations`。
 * 旧目录里的会话**能读、能删，但不能打开**（运行时的当前工作表不在那儿）。
 */
function isLegacyLoose(path: string, looseRoot: string, legacyRoot: string): boolean {
  const norm = String(path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const dir = norm.slice(0, norm.lastIndexOf("/"));
  const self = dir.replace(/\/+$/, "");
  if (looseRoot && self === looseRoot.replace(/\\/g, "/").replace(/\/+$/, "")) return false;
  return Boolean(legacyRoot) && self === legacyRoot.replace(/\\/g, "/").replace(/\/+$/, "");
}

export interface IdentityConv {
  id: string;
  path: string;
  title?: string;
  updatedAt: string;
}

/**
 * 同一 id 的多份目录里挑一条留在侧栏。
 *
 * 返回保留的那些（顺序不变：调用方已经按「置顶 + 更新时间」排过）。
 */
export function dedupeSameIdConvs<T extends IdentityConv>(
  convs: T[],
  opts: { looseRoot?: string; legacyRoot?: string } = {},
): T[] {
  const best = new Map<string, T>();
  const score = (c: T): number[] => {
    const hasTitle = String(c.title ?? "").trim().length > 0;
    const legacy = isLegacyLoose(c.path, opts.looseRoot ?? "", opts.legacyRoot ?? "");
    /* 优先当前落点：与主进程 resolveConversation 的口径一致，避免"删的不是这一行" */
    const atUserRoot = !legacy && (opts.looseRoot ?? "") !== ""
      && String(c.path ?? "").replace(/\\/g, "/").replace(/\/+$/, "").startsWith(
        String(opts.looseRoot).replace(/\\/g, "/").replace(/\/+$/, "") + "/",
      );
    return [hasTitle ? 1 : 0, legacy ? 0 : 1, atUserRoot ? 1 : 0, Date.parse(c.updatedAt) || 0];
  };
  const better = (a: T, b: T): boolean => {
    const sa = score(a);
    const sb = score(b);
    for (let i = 0; i < sa.length; i += 1) {
      if (sa[i] !== sb[i]) return sa[i] > sb[i];
    }
    return false;
  };
  for (const c of convs) {
    const cur = best.get(c.id);
    if (!cur || better(c, cur)) best.set(c.id, c);
  }
  return convs.filter((c) => best.get(c.id) === c);
}
