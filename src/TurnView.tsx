/**
 * 一轮对话的渲染：用户消息 + 过程折叠体 + 答案 + 后续过程 + 附注。
 *
 * ## 形态
 *
 * ```
 * ┌ 你：帮我看看这个仓库的构建为什么失败
 * │
 * ├ ▸ 已完成 · 23s · 12 个工具          ← 折叠体 header（答案之前的过程）
 * │   ├ 思考过程 · 18 行
 * │   ├ 已读取 package.json
 * │   ├ 已执行 npm run build            ← 失败时这行带红点
 * │   └ …
 * │
 * ├ 找到原因了：vite 的 safe-delete shim 拦了清 dist…
 * │
 * └ ▸ 后续正在执行 · 1 个工具           ← 答案之后才发生的动作，画在下面
 *     └ 正在执行 python - <<'EOF'
 * ```
 *
 * 后续段不是"第二轮"：它没有新的用户提问，仍属于同一轮，只是产生得
 * 比答案晚。放在答案下方才不改变因果顺序。
 *
 * 折叠一次，就只剩问题 + 答案。想看过程再展开一次。这是本文件存在的全部理由。
 *
 * ## 折叠体 header 只说三件事
 *
 * 状态、时长、工具数。
 *
 * **不回显当前命令**（pi-desktop 的 ADR 明确否掉了这条）：一条 shell 命令
 * 可以任意长，塞进 header 会把时长和计数挤出可视区，用户反而看不到"跑了多久"。
 * 想知道在执行什么，展开看那一行就有了。
 *
 * ## 状态优先级：失败 > 停止 > 运行中 > 已完成
 *
 * 失败优先于停止 —— 因为"没产出答案却显示正常"是最坏的误导。
 */
import { useEffect, useRef, useState } from "react";
import { userBubblePreview } from "./queue";
import {
  AlertTriangle, Check, ChevronDown, ChevronUp, Copy, GitBranch, Pencil, RefreshCw, Share2, Square,
} from "lucide-react";
import type { ChatBlock } from "./usePiRuntime";
import { splitUserAttachments } from "./attachment-note";
import { BlockView, fmtDuration, SentFileChips } from "./components";
import { deliverablesFrom } from "./deliverables";
import catUrl from "./assets/cortex-cat.gif";
import { MessageBody } from "./Markdown";
import { shortFile } from "./edit-group";
import {
  branchAvailability,
  copyPayload,
  regenerateAvailability,
} from "./message-actions";
import {
  DEFAULT_DENSITY,
  normalizeDensity,
  planDensityGroups,
  type DensityItem,
  type TranscriptDensity,
} from "./density";
import {
  MIN_VISIBLE_MS,
  beginAutoCollapse,
  cancelAutoCollapse,
  clearAutoCollapse,
  disclosureKey,
  resolveOpen,
  setChoice,
  setReading,
  shouldCollapseNow,
  type AutoCollapsePending,
  type DisclosureState,
} from "./disclosure-choice";
import {
  isLiveThinking,
  turnProcessBlocks,
  turnStartsOpen,
  visibleStepCount,
  type TurnGroup,
} from "./turn-group";

export type TurnPhase = "failed" | "stopped" | "running" | "completed";

/**
 * 判定一轮的状态。
 *
 * ## 为什么"工具失败"不等于"这一轮失败"
 *
 * 这是最容易误判的一处，E2E 立刻抓到了：
 *
 * 工具失败是**过程**的一部分。模型跑一条命令、发现报错、换一条路、
 * 然后给出正确结论 —— 这是正常的排查流程，甚至是最有价值的那种。
 * 把这种轮次标成"失败"，等于惩罚它做对了事。
 *
 * 那什么叫真失败？**没有产出答案**。用户发一个问题，最后没得到回答，
 * 无论中途工具成没成，这一轮对用户来说就是失败的。
 *
 * 所以判据是"有答案 + 有失败迹象"这个组合：
 *   · 有答案 + 有工具失败 → completed（过程中的尝试，不影响结论）
 *   · 无答案 + 有工具失败 → failed
 *   · 无答案 + 无失败迹象 → completed（纯工具轮次本来就不产出文本）
 *
 * @param live 这一轮仍在执行（最后一个 turn 且 streaming）
 * @param aborted 用户主动中止过
 */
export function turnPhase(turn: TurnGroup, live: boolean, aborted: boolean): TurnPhase {
  if (live) return "running";
  /*
   * 还有工具停在 running（典型是审批还没点）就不是失败。
   * 切走再回来时 streaming 会被清掉，中途的工具报错会把这一轮误标成
   * 「这一轮有失败」。人还没拒绝，任务也没停。
   */
  /**
   * 必须连 `trailing` 一起判：答案之后又发起的工具还在跑时，整轮明明
   * 没结束，只看 `body` 会得出「已完成」，与下方还在转的折叠体自相矛盾。
   */
  const process = turnProcessBlocks(turn);
  const waiting = process.some((b) => b.kind === "tool" && b.call?.phase === "running");
  if (waiting) return "running";
  const hasFailure = process.some(
    (b) => b.kind === "error"
      || (b.kind === "tool" && (b.call?.phase === "error" || Boolean(b.call?.blocked))),
  );
  /** 真失败 = 没答案。有答案的轮次不因为中途报错而算失败。 */
  if (hasFailure && !turn.answer) return "failed";
  if (aborted && !turn.answer) return "stopped";
  return "completed";
}

/** header 的状态文案。 */
function phaseLabel(phase: TurnPhase, thinking: boolean): string {
  switch (phase) {
    case "failed": return "这一轮有失败";
    case "stopped": return "已中止";
    case "running": return thinking ? "正在思考" : "正在处理";
    default: return "已完成";
  }
}

/**
 * 答案之后那段过程**自己**的状态。
 *
 * 整轮状态由 `turnPhase` 负责（它看 body + trailing 两段）。这里把
 * trailing 单独当一轮来判，是为了让下方折叠体说出"后续正在执行"，
 * 而不是和上方 header 重复报一遍整轮状态 —— 两处各说一套最容易
 * 让用户读不出到底哪块还在动。
 *
 * `answer: null` 是刻意的：这批动作失败就该说失败，不该因为整轮
 * 已经有答案就被 `turnPhase` 的「有答案 + 有工具失败 → completed」洗掉。
 */
function trailingPhase(turn: TurnGroup): TurnPhase {
  return turnPhase({ ...turn, body: turn.trailing, answer: null }, false, false);
}

function trailingLabel(phase: TurnPhase): string {
  switch (phase) {
    case "failed": return "后续执行有问题";
    case "stopped": return "后续已中止";
    case "running": return "后续正在执行";
    default: return "后续执行完成";
  }
}

/**
 * 阅读保护：**内容区**里有焦点或选区 → 自动关闭必须让路。
 *
 * ## 为什么只看 body，不看 header
 *
 * 这是这套模型最容易写错的一处，我第一次就踩了：
 *
 * 点击 header 会让 `<button>` 获得焦点。如果把 header 也算进"正在阅读"，
 * 那么**用户点 header 想收起**时，pointerdown 先把 reading 置 true，
 * 同一次点击里 `resolveOpen` 因为 reading 直接返回 true —— 按钮点了
 * 没反应。表现就是"折叠体打不开也关不掉"。
 *
 * 所以判定范围严格限定在内容区（body）：
 *   · 焦点在 header 上 → **不算**在阅读内容，因为用户正要切换它
 *   · 焦点在 body 里（比如点进一段推理文本、tab 到一个工具行）→ 算
 *   · 选区跨在 body 内部 → 算
 *
 * ## 关键设计：全页共用一组监听
 *
 * 每行挂一对 focusin/selectionchange 会在长对话里变成几百个监听器，
 * 而且新挂的层可能错过"事件已经发生过"的时刻。
 */
const readingSyncs = new Set<() => void>();
let hubInstalled = false;

function installReadingHub() {
  if (hubInstalled || typeof document === "undefined") return;
  hubInstalled = true;
  const syncAll = () => {
    for (const sync of [...readingSyncs]) sync();
  };
  document.addEventListener("focusin", syncAll);
  document.addEventListener("selectionchange", syncAll);
  window.addEventListener("pointerup", syncAll);
}

/** 内容区里是否有焦点或非折叠选区。 */
function ownsReading(body: HTMLElement | null): boolean {
  if (!body) return false;
  const active = document.activeElement;
  if (active && body.contains(active)) return true;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  return body.contains(sel.anchorNode) || body.contains(sel.focusNode);
}

/**
 * 一层的折叠状态。
 *
 * 三层信息分开存放（见 `disclosure-choice.ts` 的说明）：
 * 显式选择持久、阅读保护是 DOM 派生、自动默认每次渲染现算。
 *
 * @param identity 稳定标识，跨重渲染不变（用 turnId / 块 id，不用数组下标）
 */
export function useDisclosure(
  identity: string,
  automaticOpen: boolean,
  state: DisclosureState,
  onStateChange: (updater: (prev: DisclosureState) => DisclosureState) => void,
) {
  const bodyRef = useRef<HTMLDivElement | null>(null);

  /**
   * 等待自动折叠的任务。
   *
   * ## 为什么用 state 而不是 ref
   *
   * 下面的定时器 effect 要读它、`toggle` 要清它，而且"排期是否存在"
   * 会影响行为分支。用 ref 虽然也能跑，但读到的值不会触发重渲染，
   * 排期变化和渲染就对不上了。
   *
   * 只在"排期开始 / 结束"时写，不会每帧都变，所以不会抖。
   */
  const [pending, setPending] = useState<AutoCollapsePending>(clearAutoCollapse);

  useEffect(() => {
    installReadingHub();
    const sync = () => {
      const reading = ownsReading(bodyRef.current);
      onStateChange((prev) => setReading(prev, identity, reading));
    };
    readingSyncs.add(sync);
    sync();
    return () => {
      readingSyncs.delete(sync);
    };
  }, [identity, onStateChange]);

  /**
   * `automaticOpen` 掉下来的那一刻做两件事：
   *
   *   1. 复查 DOM —— 阅读者可能不是通过指针/焦点进来的（浏览器查找、
   *      恢复的选区），那些情况上面的监听不会触发。
   *   2. 排一个"至少等 MIN_VISIBLE_MS"的折叠任务，而不是立刻折。
   *
   * ## 为什么两件事必须放在同一个 effect
   *
   * 它们都要读"`automaticOpen` 是不是刚从 true 变 false"，而这个判断
   * 依赖 `prevAuto.current`。分成两个 effect 会让两者都去写
   * `prevAuto.current`，谁先跑谁把它改成 false —— 另一个就读不到了。
   * 表现是"有时折有时不折"，且随 React 调度顺序变化，极难复现。
   *
   * ## 为什么需要延迟（真实体验问题）
   *
   * 只跑了一个快工具的轮次，展开→收起可能只隔 300ms。用户眼睛还没
   * 落到那一行它就没了，看起来像"什么都没发生"。
   *
   * ## 为什么不能简单 setTimeout 到点就折
   *
   * 这 3 秒里用户可能点开、可能开始读。定时器到点必须**再问一次**
   * `shouldCollapseNow`（见下面的 effect），否则会出现
   * "我明明点开了，2 秒后它自己又收起来" —— 比不做延迟更糟。
   */
  const prevAuto = useRef(automaticOpen);
  useEffect(() => {
    const wasOpen = prevAuto.current;
    prevAuto.current = automaticOpen;

    if (automaticOpen) {
      /* 重新展开（新的一轮开始 / 用户展开）→ 撤掉排期。 */
      setPending((p) => (p.pending ? clearAutoCollapse() : p));
      return;
    }
    if (!wasOpen) return;  // 一直是收起状态，没什么可做

    if (ownsReading(bodyRef.current)) {
      onStateChange((prev) => setReading(prev, identity, true));
    }
    setPending(beginAutoCollapse(Date.now()));
  }, [automaticOpen, identity, onStateChange]);

  /**
   * 到点执行折叠。
   *
   * 依赖里带了 `state`：用户在等待期间点了展开会写入 choice，
   * 这时 effect 重跑，`shouldCollapseNow` 读到 hasChoice 返回 false，
   * 排期被清掉。这比"定时器不管怎样都开火"安全。
   */
  useEffect(() => {
    if (!pending.pending) return;
    const delay = Math.max(0, MIN_VISIBLE_MS - (Date.now() - pending.since));
    const timer = window.setTimeout(() => {
      const verdict = shouldCollapseNow({
        pending,
        hasChoice: state.choices.has(identity),
        reading: state.reading.has(identity),
        now: Date.now(),
      });
      if (verdict.collapse) {
        /* 折叠 = 写一条"关"的显式选择，与手动收起走同一条路径。 */
        onStateChange((prev) => setChoice(prev, identity, false));
        setPending(clearAutoCollapse());
      } else {
        /**
         * 没折成。
         *
         * ## 为什么必须重新排期（而不是原地保留）
         *
         * 不折的原因有两类，处理方式不同：
         *
         *   · **会自己消失的**（用户正在读）—— 读完应当重新有机会折叠
         *   · **不会消失的**（用户已表态）—— 本来就该永远保持现状
         *
         * 第一类必须让 effect 再跑一次。**不能写 `setPending((p) => p)`**：
         * React 用 Object.is 比较，返回同一引用会直接跳过重渲染，
         * effect 不重跑 —— 于是"等用户读完再折"永远不会发生。
         * 我第一版就是这么写的，类型检查完全通过，但行为是死的。
         *
         * 用新的 `since` 会得到一个新对象，effect 依赖变了就重跑，
         * 相当于"再等一个 MIN_VISIBLE_MS 再看一眼"。
         */
        if (verdict.reason === "reading") {
          setPending(beginAutoCollapse(Date.now()));
        } else {
          /* 用户已表态 / 无待办 → 不再排期，保持现状。 */
          setPending(clearAutoCollapse());
        }
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [pending, identity, state, onStateChange]);

  /**
   * ## 待折叠期间必须仍然"展开"
   *
   * 这是我把逻辑接进 UI 时踩的最关键一个坑，而且是 e2e 抓出来的：
   *
   * 第一版只写了"排期 + 到点写一条 close 的 choice"，但 `open` 仍然是
   *
   *     resolveOpen(identity, automaticOpen, state)
   *
   * 而 `automaticOpen` 在轮次结束时**立刻**变成 false。于是
   * `resolveOpen` 当场返回 false，DOM 上的 `open` class 立刻消失 ——
   * 用户看到的就是"瞬间收起"。延迟只作用在了**之后写 choice** 那一步，
   * 根本没作用在视觉上。
   *
   * 实测证据：一个 15 步的轮次结束后，采样到**第 3ms 就已经收起**。
   * 纯函数门禁 16 项全绿，但用户看到的行为和没做这个功能一模一样。
   *
   * 修法：待折叠期间把 `automaticOpen` 视为 true 传给 `resolveOpen`。
   * 这样视觉保持展开，3 秒后定时器到点再真正转折。
   */
  const holdingOpen = pending.pending;
  const open = resolveOpen(identity, automaticOpen || holdingOpen, state);

  const toggle = () => {
    const next = !open;
    /**
     * 手动切换要**同时清掉阅读保护**。
     *
     * 否则会出现这种死角：用户在内容里选了段文字 → reading=true →
     * 点 header 想收起 → reading 仍然 true → 收不起来。
     * 用户的明确操作优先于任何隐式保护。
     *
     * ## 还要取消待办的自动折叠
     *
     * `hasChoice` 虽然能挡住那次折叠，但定时器还在。等用户又点回展开时
     * choice 记的是 open=true，旧定时器到点被挡住属于**侥幸正确**。
     * 显式取消让"一次操作只影响它该影响的那次折叠"。
     */
    setPending((p) => cancelAutoCollapse(p));
    onStateChange((prev) => {
      const cleared = setReading(prev, identity, false);
      return setChoice(cleared, identity, next);
    });
  };

  return { open, toggle, bodyRef };
}

/** 三个消息级动作的回调。缺哪个就不渲染哪个按钮。 */
export type TurnActions = {
  onCopy: (text: string) => void;
  onRegenerate: (turn: TurnGroup) => void;
  onBranch: (turn: TurnGroup, entryId: string) => void;
  /**
   * 编辑：把这条用户消息的原文填回输入框，用户改完再发送。
   *
   * **不走会话树分叉。** 分叉依赖 Pi 的 entryId，历史回填块和文本对不上时
   * `navigateTree` 会抛 `Entry not found`，点一下就报错。豆包式编辑是
   * 「改完再发一条」，不是「把后面的对话折叠掉」。
   */
  onEditUser: (text: string) => void;
  /** 该轮 user 块在 Pi 会话树里的真实入口 id（历史回填的块没有）。 */
  entryIdOf: (turn: TurnGroup) => string | undefined;
  /** 该轮之后还有几轮 —— 决定「重新生成会不会丢东西」。 */
  laterTurnsOf: (turn: TurnGroup) => number;
};

/** 悬停时间：今天只显示钟点，更早的带月日。 */
function userMsgTime(at: number): string {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) return `今天 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/**
 * 用户气泡的悬停操作条。
 *
 * 默认不占位：只在鼠标停在这条用户消息上（或键盘聚焦到按钮）时出现。
 * 复制、编辑都不依赖会话树 —— 文本就在气泡里，不需要 entryId。
 */
/**
 * 用户气泡。长补充默认只露预览，点开再看全文。
 *
 * 插话经常是一整段背景。按全文撑开时，一条就能盖住过程折叠体和输入框
 * （用户截图：右栏气泡铺到页面底部）。折叠只影响展示，原文仍在块里。
 */
function UserBubble({
  text,
  note,
  onOpenFile,
}: {
  text: string;
  note?: string;
  onOpenFile?: (path: string) => void;
}) {
  const visible = splitUserAttachments(text);
  const { preview, folded } = userBubblePreview(visible.text);
  const [open, setOpen] = useState(false);
  const shown = folded && !open ? preview : visible.text;
  return (
    <div className="message-content">
      {visible.text ? (
        <span className={folded && !open ? "user-bubble-clip" : undefined}>{shown}</span>
      ) : null}
      {folded ? (
        <button
          type="button"
          className="user-bubble-more"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "收起" : "展开全文"}
        </button>
      ) : null}
      <SentFileChips files={visible.files} onOpen={onOpenFile} />
      {note ? <span className="steer-note">{note}</span> : null}
    </div>
  );
}

function UserMsgBar({
  text,
  at,
  onCopy,
  onEdit,
  onHide,
}: {
  text: string;
  at: number;
  onCopy: () => void;
  onEdit: () => void;
  onHide: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [menu, setMenu] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const openMenu = () => {
    if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    setMenu(true);
  };
  const closeMenu = () => {
    if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setMenu(false), 160);
  };
  const time = userMsgTime(at);
  const copy = () => {
    onCopy();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="user-msg-bar" role="toolbar" aria-label="用户消息操作">
      {time ? <span className="user-msg-time">{time}</span> : null}
      <button type="button" className="user-msg-act" title="复制这条消息" aria-label="复制" onClick={copy}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <button type="button" className="user-msg-act" title="复制这条消息，便于转发" aria-label="分享" onClick={copy}>
        <Share2 size={13} />
      </button>
      <button
        type="button"
        className="user-msg-act"
        title="填回输入框，改完再发送"
        aria-label="编辑"
        disabled={!text.trim()}
        onClick={onEdit}
      >
        <Pencil size={13} />
      </button>
      <span className="user-msg-more" onMouseEnter={openMenu} onMouseLeave={closeMenu}>
        <button
          type="button"
          className="user-msg-act"
          title="更多"
          aria-label="更多"
          aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >···</button>
        {menu ? (
          <span className="user-msg-menu" role="menu">
            <button type="button" role="menuitem" onClick={onHide}>仅从本页隐藏</button>
          </span>
        ) : null}
      </span>
    </div>
  );
}

/**
 * 一轮的完整渲染。
 */
export function TurnView({
  turn,
  live,
  aborted,
  showThinking,
  disclosure,
  onDisclosureChange,
  actions,
  density,
  onOpenFile,
  workspace = "",
}: {
  turn: TurnGroup;
  live: boolean;
  aborted: boolean;
  showThinking: boolean;
  disclosure: DisclosureState;
  onDisclosureChange: (updater: (prev: DisclosureState) => DisclosureState) => void;
  /** 点改过的文件，在右侧打开内容。 */
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
  /** 相对路径拼到这里。没有时只认绝对路径。 */
  workspace?: string;
  /**
   * 消息级操作。**可选** —— 挂载页（e2e）和只读场景不传。
   *
   * 这样设计而不是内部写死回调：这些操作会改会话（截断、分叉），
   * 属于运行时职责，渲染层只负责把意图报上去。缺了就不显示按钮，
   * 而不是显示一个点了不响应的假按钮。
   */
  actions?: TurnActions;
  /** 展示密度，默认全折叠。见 `density.ts`。 */
  density?: TranscriptDensity;
}) {
  const [userHidden, setUserHidden] = useState(false);
  const phase = turnPhase(turn, live, aborted);
  /**
   * 归一化在渲染期做，不在存储期做。
   *
   * 设置里可能是脏值（手改配置、旧版本遗留），如果存储期归一，
   * 用户改了配置文件后要重启才生效。渲染期归一让下一次重绘就正常，
   * 且脏值不会让整个对话崩掉。
   */
  const mode = normalizeDensity(density ?? DEFAULT_DENSITY);
  /**
   * 两段的铺法都在这一层算好：`ProcessRows` 只负责把计划画出来。
   * 这样密度计划只有一个来源，前后两段不会出现"一边聚合一边平铺"。
   */
  const bodyPlan = planDensityGroups(turn.body, mode);
  const trailingPlan = planDensityGroups(turn.trailing, mode);
  const process = turnProcessBlocks(turn);
  /** 最后一段过程块可能是 trailing 里的 —— 别只盯着 body 的尾巴。 */
  const thinkingNow = live && isLiveThinking(process[process.length - 1] ?? ({} as ChatBlock));

  const steps = visibleStepCount(turn.body, { showThinking, live });
  const automaticOpen = turnStartsOpen(steps, { live });
  const id = disclosureKey("turn", turn.turnId);
  const d = useDisclosure(id, automaticOpen, disclosure, onDisclosureChange);

  /**
   * 后续段用**独立**的折叠 identity：和主体共用一个 key 会让「展开过程」
   * 顺带把答案下面那段也打开（或反过来），而它们是两次不同的阅读意图。
   * 默认展开条件带上「后续里还有工具在跑」—— 正在执行的动作不能因为
   * 步数阈值被收起来，那正是用户最需要看见的一行。
   */
  const trailingSteps = visibleStepCount(turn.trailing, { showThinking, live });
  const trailingRun = turn.trailing.some((b) => b.kind === "tool" && b.call?.phase === "running");
  const trailingAutoOpen = turnStartsOpen(trailingSteps, { live: live || trailingRun });
  const td = useDisclosure(
    disclosureKey("turn-trailing", turn.turnId),
    trailingAutoOpen,
    disclosure,
    onDisclosureChange,
  );
  const laterPhase = trailingPhase(turn);
  const trailingTools = turn.trailing.filter((b) => b.kind === "tool").length;
  /**
   * 这一轮写出的文件。挂在答案下面，不塞进折叠体。
   * 折叠过程之后用户仍能点开交付物，并在右侧预览、在访达里定位。
   */
  const made = deliverablesFrom(
    process.flatMap((b) => {
      if (b.kind !== "tool" || !b.call) return [];
      return [{
        tool: b.call.tool,
        arg: b.call.arg,
        result: b.call.result,
        file: b.call.file,
        phase: b.call.phase,
      }];
    }),
    workspace,
    turn.answer?.text ?? "",
  );

  /** 主 header 报整轮工具总数（含后续段），不能只报答案前那批。 */
  const tools = process.filter((b) => b.kind === "tool").length;
  const elapsed = turnElapsed(turn, live);

  return (
    <div className="turn" data-turn-id={turn.turnId}>
      {/* 用户消息：右对齐带底色，不做 markdown 解释 —— 他敲什么就该看到什么 */}
      <div className={`message user${userHidden ? " hidden-user" : ""}`} data-block-id={turn.user.id}>
        {actions && !userHidden ? (
          <UserMsgBar
            text={splitUserAttachments(turn.user.text ?? "").text}
            at={turn.user.at}
            onCopy={() => actions.onCopy(splitUserAttachments(turn.user.text ?? "").text)}
            onEdit={() => actions.onEditUser(splitUserAttachments(turn.user.text ?? "").text)}
            onHide={() => setUserHidden(true)}
          />
        ) : null}
        {userHidden ? (
          <button type="button" className="user-msg-restore" onClick={() => setUserHidden(false)}>
            这条消息已从本页隐藏 · 恢复
          </button>
        ) : (
        <UserBubble text={turn.user.text ?? ""} note={turn.user.steerNote} onOpenFile={onOpenFile} />
        )}
      </div>

      {/*
        身份行在助手区开头，不挂在答案上。

        挂在答案上会漏掉两种真实轮次：工具失败后没有正文（截图里那轮
        「今天天气如何」），以及还在跑、答案还没出来。WorkBuddy 是助手
        一开始输出就有图标，不是等结论落地才出现。
        只说「是谁」。时长和「正在思考」仍由下面的折叠体负责。
      */}
      <AssistantIdentity />

      {steps > 0 ? (
        <section className={`turn-process ${phase}${d.open ? " open" : ""}`}>
          <button
            className="turn-process-head"
            aria-expanded={d.open}
            aria-controls={`tp-body-${turn.turnId}`}
            onClick={d.toggle}
          >
            <span className="tp-icon" aria-hidden>
              {phase === "failed" ? <AlertTriangle size={13} />
                : phase === "stopped" ? <Square size={11} />
                  : phase === "running" ? <RefreshCw size={12} className="tp-spin" />
                    : <Check size={13} />}
            </span>
            <span className="tp-label">{phaseLabel(phase, thinkingNow)}</span>
            {elapsed ? <><span className="tp-sep">·</span><span className="tp-meta">{elapsed}</span></> : null}
            {tools > 0 ? <><span className="tp-sep">·</span><span className="tp-meta">{tools} 个工具</span></> : null}
            <span className="tp-caret" aria-hidden>
              {d.open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </span>
          </button>

          <div ref={d.bodyRef} className="turn-process-body" hidden={!d.open}>
            {/*
              过程内的铺法由展示密度决定（见 `density.ts`）：

                · flat          → 完全按原序平铺，不做 edit 聚合
                · command-first → 命令（bash/powershell）提到外层单独成行，
                                  其余仍按 edit 聚合
                · fully-folded  → 全部按 edit 聚合（默认）

              `useDensityGroups` 把这件事算成一个有序的渲染计划，
              避免在 JSX 里写三层嵌套条件。
            */}
            <ProcessRows
              items={bodyPlan}
              showThinking={showThinking}
              disclosure={disclosure}
              onDisclosureChange={onDisclosureChange}
              onOpenFile={onOpenFile}
            />
          </div>
        </section>
      ) : null}

      {/* 答案永远在折叠体外面：它是这一轮产出的东西，不是过程的一部分 */}
      {turn.answer ? (
        <div className="message assistant" data-block-id={turn.answer.id}>
          <div className="message-content plain">
            <MessageBody text={turn.answer.text ?? ""} rich />
            <SentFileChips
              files={made.map((f) => ({ path: f.path, isDir: false }))}
              onOpen={onOpenFile}
              reveal
            />
          </div>
        </div>
      ) : null}

      {/*
        回答的操作栏：只在**有答案且不在执行中**时出现。

        刻意不放 hover 才显示的浮层（很多产品那样做）：这些操作会改动
        会话内容，藏起来反而让用户以为是"随便点一下没事"。常驻一行、
        小字号、灰色，比悬停浮层更难误触，也更容易被发现。
      */}
      {turn.answer && actions ? (
        <MessageActionBar
          turn={turn}
          actions={actions}
          active={live}
        />
      ) : null}

      {/*
        答案**之后**才发生的动作，必须画在答案下面。

        这是修掉时间倒置的关键：旧逻辑把 turn 内所有过程块塞进同一个
        `body`，而 `body` 固定渲染在答案上方 —— 于是「先说计划 → 再发命令」
        会显示成命令在计划上面，用户读起来像是结果先于原因。现在这批块
        走独立折叠体，位置与真实时序一致，且不与主折叠体共享展开状态。
      */}
      {trailingSteps > 0 ? (
        <section
          className={`turn-process turn-process-later ${laterPhase}${td.open ? " open" : ""}`}
          data-trailing="1"
        >
          <button
            className="turn-process-head"
            aria-expanded={td.open}
            aria-controls={`tp-later-${turn.turnId}`}
            onClick={td.toggle}
          >
            <span className="tp-icon" aria-hidden>
              {laterPhase === "failed" ? <AlertTriangle size={13} />
                : laterPhase === "stopped" ? <Square size={11} />
                  : laterPhase === "running" ? <RefreshCw size={12} className="tp-spin" />
                    : <Check size={13} />}
            </span>
            <span className="tp-label">{trailingLabel(laterPhase)}</span>
            {trailingTools > 0 ? <><span className="tp-sep">·</span><span className="tp-meta">{trailingTools} 个工具</span></> : null}
            <span className="tp-caret" aria-hidden>
              {td.open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </span>
          </button>

          <div ref={td.bodyRef} className="turn-process-body" hidden={!td.open}>
            <ProcessRows
              items={trailingPlan}
              showThinking={showThinking}
              disclosure={disclosure}
              onDisclosureChange={onDisclosureChange}
              onOpenFile={onOpenFile}
            />
          </div>
        </section>
      ) : null}

      {/*
        插话挂在本轮末尾，不另开一轮。
        上一轮因此不会被标成已完成；补充说明在任务还在跑时也能看见。
      */}
      {turn.supplements.map((b) => (
        <div className="message user steer-supplement" key={b.id} data-block-id={b.id}>
          <UserBubble text={b.text ?? ""} note={b.steerNote} onOpenFile={onOpenFile} />
        </div>
      ))}

      {/* 告警/旁注永不被折叠：藏起来等于让问题静默 */}
      {turn.attached.map((b) => (
        <BlockView
          b={b}
          key={b.id}
          disclosure={disclosure}
          onDisclosureChange={onDisclosureChange}
          onOpenFile={onOpenFile}
        />
      ))}
    </div>
  );
}

/**
 * 一轮的身份行：猫 + 「Cortex」。
 *
 * 不走 `CortexAvatar`。那个组件是应用图标（侧栏、欢迎页、菜单都用它），
 * 对话里换脸不应该把那些地方一起换掉。这张图只服务这一行。
 * 不报时长、不报思考状态 —— 那些归折叠体。
 *
 * 头像是一张循环 GIF（眨眼 + 弯眼笑 + 左右耳抖），img 原生播放动图，无需额外状态机。
 */
function AssistantIdentity() {
  return (
    <div className="asst-identity">
      <img className="asst-mark" src={catUrl} width={22} height={22} alt="" draggable={false} />
      <span>Cortex</span>
    </div>
  );
}

/**
 * 答案下方的一行操作：复制 / 重新生成 / 分支。
 *
 * ## 不可用时为什么仍然渲染按钮（而不是隐藏）
 *
 * 隐藏会让用户以为"这个功能不存在"。渲染成禁用态 + `title` 写清原因，
 * 用户能学到**为什么**不能做（比如"这条历史消息没有可用的分叉点"），
 * 这是可发现的诚实，比静默消失好。
 */
function MessageActionBar({
  turn,
  actions,
  active,
}: {
  turn: TurnGroup;
  actions: TurnActions;
  active: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const entryId = actions.entryIdOf(turn);
  const later = actions.laterTurnsOf(turn);

  const regen = regenerateAvailability(turn, { active });
  const branch = branchAvailability(entryId, { active, hasLaterTurns: later > 0 });

  const copy = () => {
    actions.onCopy(copyPayload(turn));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="msg-actions">
      <button
        className={`msg-act${copied ? " done" : ""}`}
        onClick={copy}
        title="复制这条答复"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        {copied ? "已复制" : "复制"}
      </button>

      <button
        className="msg-act"
        disabled={!regen.enabled}
        title={regen.reason ?? (later > 0 ? `重新回答本轮（会丢弃后面 ${later} 轮）` : "重新回答本轮")}
        onClick={() => regen.enabled && actions.onRegenerate(turn)}
      >
        <RefreshCw size={12} />
        重新生成
      </button>

      <button
        className="msg-act"
        disabled={!branch.enabled}
        title={branch.reason ?? "从这一轮分叉出一条新会话"}
        onClick={() => branch.enabled && entryId && actions.onBranch(turn, entryId)}
      >
        <GitBranch size={12} />
        分支
      </button>
    </div>
  );
}

/**
 * 这一轮的耗时。
 *
 * 只用块上真实记录的时间戳。历史回填的块可能没有可靠的 at（
 * 都是 hydrate 时刻的时间），所以差值异常大时宁可不显示 —— 显示"3 天前
 * 到今天"比不显示更糟。
 */
function turnElapsed(turn: TurnGroup, live: boolean): string {
  /** 后续段的时间戳也要算进去，否则"答完又跑了 30s"会被报成答完即止。 */
  const ats = [turn.user.at, ...turnProcessBlocks(turn).map((b) => b.at), turn.answer?.at ?? 0]
    .filter((n) => typeof n === "number" && n > 0);
  if (ats.length < 2) return "";
  const start = Math.min(...ats);
  const end = live ? Date.now() : Math.max(...ats);
  const ms = end - start;
  if (ms <= 0 || ms > 6 * 3600_000) return "";
  return fmtDuration(ms);
}

/** 供门禁静态断言：折叠体 header 只允许这三项元数据。 */
export const TURN_HEADER_CONTRACT = {
  shows: ["status", "duration", "toolCount"],
  /** 明确禁止：回显当前命令（会把元数据挤出可视区）。 */
  forbidden: ["command", "arg"],
} as const;

/**
 * 折叠体内部的铺法，主过程段（`body`）与后续过程段（`trailing`）共用。
 *
 * 过程内的铺法由展示密度决定（见 `density.ts`）：
 *
 *   · flat          → 完全按原序平铺，不做 edit 聚合
 *   · command-first → 命令（bash/powershell）提到外层单独成行，其余仍按 edit 聚合
 *   · fully-folded  → 全部按 edit 聚合（默认）
 *
 * `useDensityGroups` 把这件事算成一个有序的渲染计划，避免在 JSX 里写
 * 三层嵌套条件。两段必须走同一套铺法，否则同一轮里答案前后的工具会
 * 长得不一样，看起来像两种东西。
 */
function ProcessRows({
  items,
  showThinking,
  disclosure,
  onDisclosureChange,
  onOpenFile,
}: {
  items: DensityItem[];
  showThinking: boolean;
  disclosure: DisclosureState;
  onDisclosureChange: (updater: (prev: DisclosureState) => DisclosureState) => void;
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
}) {
  return (
    <>
      {items.map((item) =>
        item.kind === "detached-run" ? (
          /* 命令优先模式：命令单独成行，视觉上比组内更醒目一点 */
          <div className="tp-row tp-row-run" key={item.key} data-block-id={item.block.id}>
            <BlockView
              b={item.block}
              showThinking={showThinking}
              disclosure={disclosure}
              onDisclosureChange={onDisclosureChange}
              onOpenFile={onOpenFile}
            />
          </div>
        ) : item.kind === "edit-group" ? (
          <div className="tp-row" key={item.key}>
            <EditGroupCard group={item.group} onOpenFile={onOpenFile} />
          </div>
        ) : (
          <div
            className={`tp-row${item.block.kind === "thinking" && isLiveThinking(item.block) ? " tp-row-live" : ""}`}
            key={item.key}
            data-block-id={item.block.id}
          >
            <BlockView
              b={item.block}
              showThinking={showThinking}
              disclosure={disclosure}
              onDisclosureChange={onDisclosureChange}
              onOpenFile={onOpenFile}
            />
          </div>
        ),
      )}
    </>
  );
}

/**
 * 编辑组卡片：标题 + 组内单行 + 实时状态。
 *
 * 视觉上比单行重一点（浅底、圆角），但**远轻于工具卡片** ——
 * 它聚合的是 2~N 行，摊薄后每行成本更低。只在过程折叠体内渲染：
 * 它描述的是"这一轮改了哪批文件"，属于过程，不是答案。
 */
function EditGroupCard({
  group,
  onOpenFile,
}: {
  group: ChatBlock[];
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
}) {
  const calls = group.map((b) => b.call!).filter(Boolean);
  const files = new Set(calls.map((c) => shortFile(c.arg)));
  const running = calls.some((c) => c.phase === "running");
  const failed = calls.some((c) => c.phase === "error" || c.blocked);
  const added = calls.reduce((n, c) => n + (c.diffStat?.added ?? 0), 0);
  const removed = calls.reduce((n, c) => n + (c.diffStat?.removed ?? 0), 0);

  return (
    <div className={`edit-group ${running ? "live" : ""} ${failed ? "bad" : ""}`}>
      <div className="edit-group-head">
        <span className={`edit-group-ic ${running ? "live" : failed ? "bad" : ""}`}>
          {running ? <RefreshCw size={12} className="tp-spin" /> : <Check size={12} />}
        </span>
        <b>{running ? "正在编辑文件" : `已修改 ${files.size} 个文件 · ${calls.length} 处`}</b>
        {(added > 0 || removed > 0) && (
          <span className="tool-line-diff">
            {added > 0 && <em className="add">+{added}</em>}
            {removed > 0 && <em className="del">−{removed}</em>}
          </span>
        )}
      </div>
      <div className="edit-group-rows">
        {group.map((b) => <BlockView key={b.id} b={b} onOpenFile={onOpenFile} />)}
      </div>
    </div>
  );
}
