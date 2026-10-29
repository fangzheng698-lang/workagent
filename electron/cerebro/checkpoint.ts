/**
 * 检查点与回退 —— 会话级「时间机器」的纯逻辑部分。
 *
 * ## 为什么需要这个（对标的缺口）
 *
 * Claude Code 有 `/rewind`：每个 prompt 自动拍快照，能只回滚代码、只回滚
 * 对话、或两者一起，还能拿它当压缩用。Cortex 之前**完全没有** —— 模型改错
 * 十个文件，用户只能靠 git 回滚，而 git 不会帮你回滚对话。
 *
 * ## 职责边界：SDK 管对话，我们管文件
 *
 * 底层 SDK 已经有两件关键能力（`AgentSession`）：
 *   · `getUserMessagesForForking()` —— 拿到全部用户消息（= 检查点列表）
 *   · `navigateTree(entryId)` —— 回到某个节点，返回 `editorText` 供回填
 *
 * 它**只管对话树，不管磁盘文件**。所以这里负责文件那一半：
 * 记住「某个检查点之前，这些文件长什么样」，回退时按清单还原。
 *
 * 本模块刻意做成纯逻辑（注入 fs 能力），因为这是最容易写错的部分：
 * 该删的没删、该还原的漏了、把新建的文件当成"原来不存在所以跳过"……
 * 全部要能用单测钉死，而不是靠"跑一遍看看"。
 *
 * ## 三种文件状态，回退时处理方式完全不同
 *
 * 这是最容易出错的地方。设检查点 C 之前，文件 F 的状态有：
 *
 *   1. F 存在，C 之后被改 → 用快照还原
 *   2. F 原本**不存在**，C 之后被创建 → 回退必须**删掉**
 *   3. F 存在但 C 之后没动过 → 不碰（别用旧快照覆盖用户后来的手动改动）
 *
 * 第 2 种如果漏了，回退完看起来"什么都没发生"——新建的文件还躺在那儿。
 * 这是 Claude Code 文档里也强调的坑（它的 Bash 改动不追踪、符号链接跳过）。
 */

/** 一个文件在检查点被拍下时的样子。 */
export interface FileSnapshot {
  /** 绝对路径。 */
  path: string;
  /**
   * 快照的类型。
   *
   * `absent` 是**关键**：它表示"这个检查点之前该文件不存在"。
   * 没有这一种，就无法区分「没记录」和「原本没有」——
   * 前者不该动，后者必须删。
   */
  kind: "file" | "absent";
  /** kind=file 时：快照副本的绝对路径。 */
  snapshotPath?: string;
}

/** 一个检查点 = 一次用户 prompt 之前的状态。 */
export interface Checkpoint {
  /** 对应会话树里的 entryId（SDK 的 navigateTree 认这个）。 */
  entryId: string;
  /** unix ms。 */
  at: number;
  /** 用户那句话（菜单里显示，通常截断）。 */
  label: string;
  /** 该检查点之前拍下的文件快照。 */
  files: FileSnapshot[];
}

/** 回退一个文件时要做的动作。 */
export type RestoreAction =
  | { op: "restore"; path: string; from: string }
  | { op: "delete"; path: string }
  | { op: "skip"; path: string; why: string };

/**
 * 计算回退计划 —— **纯函数，不碰磁盘**。
 *
 * 把"该做什么"和"做"分开，是为了能对计划本身做断言：
 * 一个错误的计划如果在执行前就能被看出来，就不会毁掉用户文件。
 *
 * @param snaps 检查点记录的文件快照
 * @param existsNow 探测某路径现在是否存在（注入，便于单测）
 */
export function planRestore(
  snaps: FileSnapshot[],
  existsNow: (p: string) => boolean,
): RestoreAction[] {
  const out: RestoreAction[] = [];
  for (const s of snaps) {
    if (s.kind === "absent") {
      /* 检查点前不存在 → 回退就该让它不存在。现在还在，说明是之后建的，删掉。 */
      if (existsNow(s.path)) out.push({ op: "delete", path: s.path });
      else out.push({ op: "skip", path: s.path, why: "本就不存在" });
      continue;
    }
    if (!s.snapshotPath) {
      out.push({ op: "skip", path: s.path, why: "快照文件丢失" });
      continue;
    }
    out.push({ op: "restore", path: s.path, from: s.snapshotPath });
  }
  return out;
}

/**
 * 该不该为这个文件拍快照。
 *
 * 跳过的情况（每条都有理由，不是偷懒）：
 *   · 非绝对路径 —— 拼不出可靠的快照位置
 *   · 目录 —— 目录不做内容快照（递归拷贝代价不可控）
 *   · 超过单文件上限 —— 备份一个 500MB 的文件比丢它更伤（对齐 auto-backup）
 *   · 工作区之外 —— 用户的桌面/下载目录不该被我们的快照逻辑接管
 *
 * @returns 需要拍快照返回 true
 */
export function shouldSnapshot(
  p: string,
  info: { isAbsolute: boolean; isFile: boolean; sizeBytes: number; capBytes: number; insideWorkspace: boolean },
): { ok: boolean; why?: string } {
  if (!p || !info.isAbsolute) return { ok: false, why: "非绝对路径" };
  if (!info.isFile) return { ok: false, why: "不是普通文件（目录不做快照）" };
  if (info.capBytes > 0 && info.sizeBytes > info.capBytes) {
    return { ok: false, why: `超过单文件上限（${(info.sizeBytes / 1048576).toFixed(1)}MB）` };
  }
  /**
   * 工作区之外**仍然允许**拍快照，但只在自动备份开着的时候 —— 由调用方决定。
   *
   * 这里不返回 false：用户在桌面让 agent 改文件是很常见的用法，直接拒绝
   * 等于"桌面上的改动没法回退"，比不拍更让人意外。是否允许由上层策略定。
   */
  void info.insideWorkspace;
  return { ok: true };
}

/** 把用户消息截成菜单里能看的一行。 */
export function checkpointLabel(text: string, max = 48): string {
  const one = (text ?? "").replace(/\s+/g, " ").trim();
  if (!one) return "(空消息)";
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/**
 * 检查点索引 —— 内存态 + 可序列化。
 *
 * ## 为什么要单独一个类而不是裸数组
 *
 * 拍快照发生在**工具执行前**（`tool_call` 钩子里），而"当前属于哪个
 * 检查点"只有 `before_agent_start` 时才知道。中间隔着若干次工具调用。
 * 有个显式的 `current` 指针，才不会把文件记到上一个检查点名下 ——
 * 那会导致回退时少还原一批文件，而且**不会有任何报错**。
 */
export class CheckpointIndex {
  private list: Checkpoint[] = [];
  private currentId: string | null = null;
  private readonly cap: number;

  /** @param cap 最多保留几个检查点（对齐 Claude Code 的 100） */
  constructor(cap = 100) {
    this.cap = Math.max(1, cap);
  }

  /** 开一个新检查点（每次用户发 prompt 时调）。 */
  begin(entryId: string, label: string, at = Date.now()): Checkpoint {
    const cp: Checkpoint = { entryId, at, label: checkpointLabel(label), files: [] };
    this.list.push(cp);
    this.currentId = entryId;
    /* 超出上限淘汰最旧 —— 只丢索引，快照文件由 GC 单独清 */
    while (this.list.length > this.cap) this.list.shift();
    return cp;
  }

  /** 把一次文件改动记到当前检查点名下（同一路径去重，保留最早的样子）。 */
  record(snap: FileSnapshot): boolean {
    if (!this.currentId) return false;
    const cp = this.list.find((c) => c.entryId === this.currentId);
    if (!cp) return false;
    /**
     * 去重规则：**保留最早的一条**。
     *
     * 一个文件在一个检查点里可能被改多次（edit → 再 edit）。回退目标是
     * "这个检查点开始时它长什么样"，所以后到的快照不能覆盖先到的。
     */
    if (cp.files.some((f) => f.path === snap.path)) return false;
    cp.files.push(snap);
    return true;
  }

  /** 全部检查点（旧 → 新）。 */
  all(): Checkpoint[] {
    return [...this.list];
  }

  /** 按 entryId 找。 */
  find(entryId: string): Checkpoint | undefined {
    return this.list.find((c) => c.entryId === entryId);
  }

  /** 当前正在记录的检查点。 */
  get current(): string | null {
    return this.currentId;
  }

  /** 导出（落盘用）。 */
  toJSON(): Checkpoint[] {
    return this.all();
  }

  /** 从落盘数据恢复。 */
  static fromJSON(data: unknown, cap = 100): CheckpointIndex {
    const idx = new CheckpointIndex(cap);
    if (!Array.isArray(data)) return idx;
    for (const raw of data) {
      if (!raw || typeof raw !== "object") continue;
      const c = raw as Partial<Checkpoint>;
      if (typeof c.entryId !== "string" || !c.entryId) continue;
      idx.list.push({
        entryId: c.entryId,
        at: typeof c.at === "number" ? c.at : 0,
        label: typeof c.label === "string" ? c.label : "",
        files: Array.isArray(c.files)
          ? c.files.filter(
              (f): f is FileSnapshot =>
                Boolean(f) && typeof f.path === "string" && (f.kind === "file" || f.kind === "absent"),
            )
          : [],
      });
    }
    while (idx.list.length > idx.cap) idx.list.shift();
    return idx;
  }
}

/**
 * 回退范围。对上 Claude Code 的三种恢复粒度。
 */
export type RewindScope = "both" | "code" | "conversation";

export function scopeLabel(s: RewindScope): string {
  if (s === "code") return "只回滚文件";
  if (s === "conversation") return "只回滚对话";
  return "文件 + 对话";
}
