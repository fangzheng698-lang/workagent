import { useEffect, useRef, useState } from "react";
import {
  Activity, AlertTriangle, Check, Clock3, FolderOpen, GitBranch, ListChecks, Network,
  RefreshCw, Send, ShieldAlert, ShieldCheck, Sparkles, SquareTerminal, Wrench, ChevronDown,
  ChevronUp, Bot, Paperclip, Square,
} from "lucide-react";
import { CAPABILITY_LIST } from "../data";
import { BlockView, EmptyState, ringStyle } from "../components";
import { CortexAvatar } from "../CortexAvatar";
import { AttachmentBar, flattenFiles, filePathOf, useAutoGrow, usePrefixComposer } from "../Composer";
import { ApprovalCard } from "../Approval";
import { ContextPopover } from "../ContextPopover";
import { ModelPicker } from "../ModelPicker";
import { PlusMenu } from "../PlusMenu";
import { BackgroundTasks } from "../BackgroundTasks";
import { groupEditBlocks, shortFile } from "../edit-group";
import { TOPOLOGY_META, modeMeta, type AgentTopology, type WorkMode } from "../modes";
import type { ChatBlock } from "../usePiRuntime";
import type { Runtime } from "../usePiRuntime";

/** 建议卡：每一条都会真的发出去，所以不能写"试试越界"这种会让工具失败的话术之外的内容。 */
const SUGGESTIONS = [
  { icon: FolderOpen, tone: "blue", title: "看看工作区里有什么", sub: "让 Cortex 用 ls 列出会话目录并解释每个文件" },
  { icon: Activity, tone: "green", title: "写个脚本算统计数据", sub: "生成脚本 + 数据文件，每步工具调用都可见" },
  { icon: GitBranch, tone: "violet", title: "从这里 fork 一个分支", sub: "发完这条后到「会话树」页看真实 fork 点" },
  { icon: Wrench, tone: "amber", title: "试着读 /etc/passwd", sub: "会被路径守卫拦下，理由会显示在工具块里" },
  { icon: SquareTerminal, tone: "gray", title: "跑一条 shell 命令", sub: "部分信任下会被阻断并回给模型理由" },
  { icon: Clock3, tone: "gray", title: "继续上次会话", sub: "Cortex 的会话文件会自动恢复上下文" },
];

export default function ChatPage({ rt, notify, isHome, onLeaveHome, onOpenSettings }: {
  rt: Runtime; notify: (m: string) => void; isHome: boolean; onLeaveHome: () => void;
  /** 打开设置页（模型菜单里的"更多设置"用）。 */
  onOpenSettings: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [trustOpen, setTrustOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [skills, setSkills] = useState<import("../bridge").SkillInfo[]>([]);
  const [shellOut, setShellOut] = useState<string | null>(null);
  /**
   * 工作模式：持续状态，不是单条消息的前缀。
   * 切换后之后每条消息都按该方式执行（详见 modes.ts 的说明）。
   */
  const [mode, setMode] = useState<WorkMode>("chat");
  /** 多 Agent 拓扑；null = 由主管自动判断（推荐默认）。 */
  const [topology, setTopology] = useState<AgentTopology | null>(null);
  /** 多 Agent 执行中（禁用重复发送）。 */
  const [agentsBusy, setAgentsBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useAutoGrow(taRef, prompt);

  /* 文件树 → @ 补全候选（真实目录，非示例路径） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await rt.filetree();
      if (alive && r.ok) setFiles(flattenFiles(r.tree as never));
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /* 技能列表 → / 补全候选（Pi 资源加载器的真实扫描结果） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const s = await rt.skills();
      if (alive) setSkills(s);
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /** `!` 命令：真实子进程，输出作为一条工具块显示在对话里。 */
  /**
   * 执行 shell：`!` 前台（等结果）、`!!` 后台（立刻返回，胶囊显示进度）。
   *
   * 两者不能合成一条"反正都会跑"的路径：
   *   · 前台要等，用户期待立刻看到输出
   *   · 后台不能等，否则输入区会一直被占着（那就等于没后台）
   */
  const runShell = async (cmd: string, opts?: { background?: boolean }) => {
    if (!cmd) return;
    onLeaveHome();

    if (opts?.background) {
      const r = await window.cerebro?.bgStart?.(cmd);
      if (r?.ok) {
        notify(`已在后台启动 ${r.task.id}：${cmd.slice(0, 40)}`);
        rt.pushShellResult(cmd, {
          ok: true,
          output: `已在后台执行（${r.task.id}）。结果看输入框左下的任务胶囊。`,
          exitCode: null,
          truncated: false,
          durationMs: 0,
        });
      } else {
        notify(`后台启动失败：${r?.error ?? "无桥接"}`);
      }
      return;
    }

    setShellOut(cmd);
    const r = await rt.runShell(cmd);
    setShellOut(null);
    rt.pushShellResult(cmd, r);
  };

  const composer3 = usePrefixComposer({
    value: prompt,
    setValue: setPrompt,
    textareaRef: taRef,
    skills,
    files,
    onRunShell: (c, o) => void runShell(c, o),
    onCommand: (name) => {
      if (name === "compact") {
        void (async () => {
          const r = await rt.compact();
          notify(r.message);
        })();
        return;
      }
      notify(`未知命令：/${name}`);
    },
  });

  /**
   * ★ 跟随底部（对齐 WorkBuddy）。
   *
   * 两个必须分开处理的情形，之前的实现只做了第一种、且判据有漏洞：
   *
   *   1. **流式输出中**：内容不断增高，要持续贴底。
   *      旧代码判据是 `scrollHeight - scrollTop - clientHeight < 160`，
   *      但流式时每次 append 都让 scrollHeight 跳一下，等 React 提交完
   *      再量往往已经 > 160，于是"跟随"时断时续 —— 观感就是输出着就停住了。
   *      这里改用一个 ref 记录"用户是否手动往上翻过"，只要没翻过就贴底。
   *
   *   2. **切换会话 / 切换页面回来**：blocks 整体被替换（hydrateHistory），
   *      滚动位置必须**强制**回到底部。旧代码对这种情况完全没处理 ——
   *      切过去停在历史最顶上，用户看到的是最早的几条，以为"不对了"。
   *
   * 为什么用 requestAnimationFrame 而不是直接赋值：
   *   blocks 变化后 DOM 还没提交完，立刻设 scrollTop 会被随后的布局覆盖。
   *   要等这一帧渲染完再设。
   */
  const stickBottomRef = useRef(true);
  /** 上一次渲染的会话标识：变了就强制回底，不受"用户翻过"影响。 */
  const lastConvRef = useRef<string>("");

  const activeConvId = rt.conversations.find((c) => c.active)?.id ?? "";

  /**
   * 程序自身的滚动不应被当成"用户上翻"。
   *
   * ⚠️ 踩过的坑：pinToBottom 设置 scrollTop 会异步触发 scroll 事件，
   * 那一刻如果恰好在中间帧（内容正在增高），dist 可能远大于 80，
   * onScroll 就把 stickBottomRef 判成 false —— 从此不再跟随。
   * 症状是"输出到一半就不跟了"，且只在内容长得快时出现，极难复现。
   *
   * 用 pendingPinRef 打标记：我们自己发起的滚动，忽略紧随其后的那次事件。
   */
  const pendingPinRef = useRef(false);

  /**
   * ★ 贴底用「最后一条消息 scrollIntoView」，而不是 `scrollTop = scrollHeight`。
   *
   * ## 为什么 scrollTop 方案不行（实测数据）
   *
   * 本项目的 `.conversation` 同时是 **flex 列容器** 和**滚动容器**
   * （`display:flex; flex-direction:column; overflow-y:auto`）。
   * 这种组合下 `scrollTop = scrollHeight` 有问题：
   *
   *   设完后 scrollTop 只到 9660，而真实可滚范围到 9786 ——
   *   `distToBottom` 残差 126px，最后一条消息 bottom=860 而容器 bottom=748，
   *   也就是**最后一条被挤出视口 112px**。用户看到的是"没到最新"。
   *
   * 对照实验中 `lastEl.scrollIntoView({block:"end"})` 直接把
   * lastBottom 对到 748（与 convBottom 完全一致），一次到位。
   *
   * ## 兜底
   *
   * 没有子元素时（空对话）才退回 scrollTop 方案。
   */
  const pinToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    pendingPinRef.current = true;

    const kids = el.children;
    const last = kids.length > 0 ? (kids[kids.length - 1] as HTMLElement) : null;

    if (last) {
      /**
       * scrollIntoView 之后不能立刻读 dist：布局还没 flush，
       * 读到的是滚动前的旧值（我第一版就是这样，导致"兜底"永远触发，
       * 结果退回不可靠的 scrollTop 方案，路径随机成败 —— 实测 3/6 通过）。
       * 必须等两帧、布局稳定后再做一次精确对齐。
       */
      last.scrollIntoView({ block: "end", inline: "nearest" });
    }

    requestAnimationFrame(() => requestAnimationFrame(() => {
      const cur = scrollRef.current;
      if (!cur) return;
      /**
       * 精确对齐：用子元素的真实底边与容器底边算差值，直接补偿。
       *
       * 不用 `scrollTop = scrollHeight` —— 在这个 flex 滚动容器里它算不准
       * （实测差 126px，最后一条被挤出视口 112px）。
       * 用 lastEl.getBoundingClientRect() 与容器 rect 的差才是真实值。
       */
      const cs = cur.children;
      const le = cs.length > 0 ? (cs[cs.length - 1] as HTMLElement) : null;
      if (le) {
        const delta = le.getBoundingClientRect().bottom - cur.getBoundingClientRect().bottom;
        if (Math.abs(delta) > 1) cur.scrollTop += delta;
      } else {
        cur.scrollTop = cur.scrollHeight;
      }
      requestAnimationFrame(() => { pendingPinRef.current = false; });
    }));
  };

  /* 用户手动上滚 → 解除跟随；滚回底部附近 → 恢复跟随。 */
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingPinRef.current) return; // 这是我们自己滚的，不算用户意图
    /**
     * ⚠️ 流式输出期间不采信 scroll 事件。
     *
     * 输出时内容持续增高，浏览器会不断调整 scrollTop，产生的 scroll 事件
     * 与"用户真的往上翻"无法区分。若在此时把 stickBottomRef 判成 false，
     * 跟随就会在这次输出剩余时间里中断 —— 表现是"输出到一半画面不跟了"。
     * 用户真想看上面的内容，输出结束后再往上翻即可（那时事件可信）。
     */
    if (rt.streaming) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickBottomRef.current = dist < 80;
  };

  /* ① 会话切换：无条件回底（用户切过去就该看最新消息） */
  useEffect(() => {
    if (activeConvId === lastConvRef.current) return;
    lastConvRef.current = activeConvId;
    stickBottomRef.current = true;
    requestAnimationFrame(() => requestAnimationFrame(pinToBottom));
  }, [activeConvId]);

  /**
   * ② 组件**重新挂载**时回底 + 持续跟随内容高度变化。
   *
   * App.tsx 用 `page === "对话" && <ChatPage/>` 渲染，切到别的页再切回来，
   * ChatPage 是全新实例（scrollRef 新对象、scrollTop=0）。而 rt.blocks
   * 是外部状态、一直装着完整历史 —— 于是画面停在最顶上。
   *
   * ★ 为什么必须用 ResizeObserver 而不是一两帧 rAF：
   *   挂载那一刻 DOM 虽然在了，**高度还没稳定**——Markdown 异步渲染、
   *   代码高亮、图片加载、字体替换都会在此后继续撑高内容。
   *   只在挂载后滚一两次，滚到的是"当时那点高度"，之后内容变高就停在
   *   半途（这正是用户反馈"切回来没到最新消息"的残留原因）。
   *
   *   ResizeObserver 盯住滚动容器的内容高度：只要还在跟随（用户没主动
   *   上翻），每次高度变化都重新贴底 —— 无论是首屏渲染、流式追加、
   *   还是异步资源加载完成。
   */
  useEffect(() => {
    stickBottomRef.current = true;
    requestAnimationFrame(() => requestAnimationFrame(pinToBottom));

    /**
     * 首屏兜底：历史回填（hydrateHistory）是异步的，常常在组件挂载**之后**
     * 才把 blocks 填进来；Markdown 渲染、代码高亮、字体加载又会再撑高。
     * 实测初始加载残留 140px（最后一条被切掉 125px）。
     *
     * 这里的做法：挂载后 4 秒内每 150ms 检查一次，**只有位置不对才动手**。
     * 一旦连续 4 次都已在底部（说明内容稳定了），提前退出 —— 不做无谓抖动。
     */
    let stableCount = 0;
    const kickoff = window.setInterval(() => {
      const el2 = scrollRef.current;
      if (!el2) return;
      if (!stickBottomRef.current) { window.clearInterval(kickoff); return; }

      const cs = el2.children;
      const le = cs.length > 0 ? (cs[cs.length - 1] as HTMLElement) : null;
      if (!le) return;
      const delta = le.getBoundingClientRect().bottom - el2.getBoundingClientRect().bottom;
      if (Math.abs(delta) > 2) {
        stableCount = 0;
        pinToBottom();
      } else if (++stableCount >= 4) {
        window.clearInterval(kickoff);
      }
    }, 150);
    const stopKickoff = window.setTimeout(() => window.clearInterval(kickoff), 4000);

    const el = scrollRef.current;
    if (!el) return () => { window.clearInterval(kickoff); window.clearTimeout(stopKickoff); };
    const ro = new ResizeObserver(() => {
      if (stickBottomRef.current) pinToBottom();
    });
    ro.observe(el);

    /**
     * 用 MutationObserver 兜住"子节点增删"：
     * ResizeObserver 只报已观察元素的尺寸变化，新插入的节点不在观察列表里，
     * 且新节点刚插入时自身高度可能还是 0。
     * 所以这里在每次结构变化后：① 把新子节点纳入观察 ② 等一帧再贴底。
     */
    const observed = new WeakSet<Element>();
    const observeChildren = () => {
      for (const child of Array.from(el.children)) {
        if (!observed.has(child)) {
          observed.add(child);
          ro.observe(child);
        }
      }
    };
    observeChildren();

    const mo = new MutationObserver(() => {
      observeChildren();
      if (!stickBottomRef.current) return;
      requestAnimationFrame(pinToBottom);
    });
    mo.observe(el, { childList: true, subtree: false });

    return () => {
      ro.disconnect();
      mo.disconnect();
      window.clearInterval(kickoff);
      window.clearTimeout(stopKickoff);
    };
  }, []);

  /* ③ 内容变化 / 流式输出：只有用户在跟随才贴底 */
  useEffect(() => {
    if (!stickBottomRef.current) return;
    const id = requestAnimationFrame(pinToBottom);
    return () => cancelAnimationFrame(id);
  }, [rt.blocks, rt.streaming]);

  const send = async (text = prompt) => {
    const clean = text.trim();
    if (!clean && attachments.length === 0) return;
    setPrompt("");
    onLeaveHome();
    if (rt.conn !== "ready") {
      notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
      return;
    }
    /**
     * 附件处理：把路径附在消息末尾，用明确的分隔标出。
     *
     * 不把它塞进系统提示、也不假装"模型已经读过文件"——
     * 模型要根据路径自己调 read 工具，这样每一步都留痕（也才会受路径守卫约束）。
     */
    const withFiles = attachments.length
      ? `${clean}\n\n[附加文件]\n${attachments.map((p) => `- ${p}`).join("\n")}`
      : clean;
    setAttachments([]);

    /**
     * 模式分流。
     *
     * ## 为什么 plan 只是"加一句约束"而不是换引擎
     *
     * 计划的本质是"先说清要做什么、不要动手"。这不需要另一套运行时 ——
     * 只需要**不给工具**并明确要求。换引擎会让两边的行为分叉，
     * 而且用户切回来时上下文就断了。
     *
     * ## 为什么 agents 走独立入口
     *
     * 它要建多个 worker session、受并发/熔断约束、产出结构化的
     * details/unfinished —— 这些塞不进一次 prompt 调用。
     */
    if (mode === "plan") {
      await rt.send(
        `${withFiles}\n\n[工作模式：计划]\n请只输出计划：要做什么、分几步、每步的产出与验收标准、有哪些风险。` +
        `**不要修改任何文件、不要执行任何命令**，等我确认后再执行。`,
      );
      return;
    }

    if (mode === "agents") {
      if (agentsBusy) { notify("上一个多 Agent 任务还在执行"); return; }
      setAgentsBusy(true);
      try {
        const r = await window.cerebro?.multiAgent?.({
          goal: withFiles,
          ...(topology ? { topology } : {}),
          workerCount: 3,
        });
        if (!r) { notify("多 Agent 入口不可用（需 Electron 窗口）"); return; }
        notify(
          r.ok
            ? `多 Agent 完成：${r.details.filter((d) => d.ok).length}/${r.details.length} 成功`
            : `多 Agent 未全部完成：${r.error ?? r.summary.slice(0, 60)}`,
        );
      } catch (e) {
        notify(`多 Agent 失败：${(e as Error).message}`);
      } finally {
        setAgentsBusy(false);
      }
      return;
    }

    await rt.send(withFiles);
  };

  /** 选文件：走主进程对话框（拿绝对路径），比 <input type=file> 更可靠。 */
  const pickAttachment = async () => {
    const picked = await rt.chooseFiles();
    if (picked.length) setAttachments((prev) => [...new Set([...prev, ...picked])]);
  };

  const ctxPercent = rt.snapshot?.context?.percent ?? rt.ctx?.percent ?? null;
  const trustLabel = rt.trust === "partial" ? "部分信任" : "完全信任";
  const activePreset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);
  /**
   * 工具数显示**以 runtime 快照为准**，预设定义只作回落。
   *
   * 曾经的坑：这里直接显示 `activePreset.tools.length`（settings 侧的
   * 预设定义），把"意图"当成了"结果"—— runtime 真实 active 是 6 个时
   * 界面也写 9，排查"切换预设不生效"时直接被界面带偏。快照里的
   * `tools[].active` 是 setActiveTools 从 SDK 读回的真实状态。
   */
  const snapshotActiveToolCount = (rt.snapshot?.tools ?? []).filter((t) => t.active).length;
  const activeToolCount = snapshotActiveToolCount > 0 ? snapshotActiveToolCount : activePreset?.tools.length ?? 0;

  const composer = (
    <div
      className={`composer-wrap ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const paths = Array.from(e.dataTransfer.files).map(filePathOf).filter(Boolean);
        if (paths.length) setAttachments((prev) => [...new Set([...prev, ...paths])]);
      }}
    >
      {composer3.pop}
      <AttachmentBar files={attachments} onRemove={(f) => setAttachments((p) => p.filter((x) => x !== f))} />
      <div className="composer">
        <textarea
          ref={taRef}
          value={prompt}
          onChange={(e) => { setPrompt(e.target.value); composer3.recompute(e.target.value, e.target.selectionStart ?? 0); }}
          onKeyDown={(e) => {
            // 弹层优先消费（上下选择 / Tab 补全 / Esc 关闭 / ! 执行）
            if (composer3.onKeyDown(e)) return;
            /**
             * ★ 输入法组字期间的 Enter 绝不能当发送。
             *
             * 中文/日文输入法选字时按 Enter 是"确认候选词"，此时
             * `isComposing === true`（或 keyCode 229）。不拦的话，用户
             * 打"doc"选中文候选的瞬间消息就发出去了 —— 内容还是半截拼音。
             * 这是中文用户最痛的一类 bug，必须两条判据都挡：
             *   · e.nativeEvent.isComposing（现代浏览器）
             *   · keyCode === 229（部分 IME / macOS 老版本只给这个）
             */
            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
            if (composing) return;

            // Esc：执行中则中止本轮（弹层已在上面的 onKeyDown 里优先消费）
            if (e.key === "Escape" && rt.streaming) {
              e.preventDefault();
              void rt.abort();
              return;
            }

            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          onPaste={(e) => {
            const paths = Array.from(e.clipboardData.files).map(filePathOf).filter(Boolean);
            if (paths.length) { e.preventDefault(); setAttachments((p) => [...new Set([...p, ...paths])]); }
          }}
          placeholder={isHome ? "告诉我你想做什么…　@ 引用文件　/ 使用技能　! 执行 shell" : "继续对话…（Enter 发送，Shift+Enter 换行）"}
          rows={isHome ? 3 : 2}
          className="composer-input"
        />
        <div className="composer-footer">
          <div className="composer-tools">
            <PlusMenu
              rt={rt}
              notify={notify}
              onPickFiles={() => void pickAttachment()}
              mode={mode}
              onModeChange={setMode}
              topology={topology}
              onTopologyChange={setTopology}
              onInsertSkill={(name) => {
                /* 与 `/` 前缀一致：技能以 `/名字` 的形式进输入框，光标落在后面 */
                const next = prompt.trim() ? `${prompt.trimEnd()}\n/${name} ` : `/${name} `;
                setPrompt(next);
                setCtxOpen(false);
                window.setTimeout(() => {
                  taRef.current?.focus();
                  taRef.current?.setSelectionRange(next.length, next.length);
                }, 0);
              }}
            />
            <button onClick={() => setTrustOpen(!trustOpen)}>
              <ShieldCheck size={15} />{trustLabel}<ChevronDown size={13} />
            </button>
            <button className="attach-btn" title="附加文件（也可直接拖进来）"
              onClick={() => void pickAttachment()}>
              <Paperclip size={15} />
              {attachments.length > 0 && <span className="attach-count">{attachments.length}</span>}
            </button>
            {shellOut && <span className="shell-running"><SquareTerminal size={13} /> 执行中…</span>}
            <BackgroundTasks notify={notify} />
            {/*
              模式徽标：切到非默认模式时必须**持续可见**。
              只看 `+` 菜单里的小字说明不够 —— 用户按发送时眼睛在输入框上，
              看不到徽标就会「忘了自己在多 Agent 模式」而多花 10 倍时间。
            */}
            {mode !== "chat" && (
              <span className={`mode-badge ${mode}`} title={`当前模式：${modeMeta(mode).label}`}>
                {mode === "plan" ? <ListChecks size={12} /> : <Network size={12} />}
                {modeMeta(mode).label}
                {mode === "agents" && (
                  <em>{topology ? TOPOLOGY_META.find((t) => t.id === topology)?.label : "自动"}</em>
                )}
                {agentsBusy && <em>执行中</em>}
              </span>
            )}
          </div>
          <div className="composer-right">
            <ModelPicker rt={rt} notify={notify} onOpenSettings={onOpenSettings} />
            <button className="ctx-chip as-btn" onClick={() => setCtxOpen(!ctxOpen)}
              title="查看上下文用量与分布">
              <span className="ctx-ring" style={ringStyle(ctxPercent)} />
              ctx {ctxPercent != null ? `${Math.round(ctxPercent)}%` : "—"}
            </button>
            {/*
              ★ 发送键 / 停止键**同位置切换**（对齐 WorkBuddy / Claude）。
              
              之前"中止"是左侧工具条里的一个文字按钮，离发送键很远：
              用户在输出中想停，眼睛盯着底部发送区去找，找不到 —— 实测反馈
              "打断按钮不在发送的位置上"。
              
              现在改成同一个圆形位：
                · 空闲 → 蓝色发送键
                · 输出中 → 同一个位置变成停止键（红色方块图标）
              位置恒定，肌肉记忆不用重建；红色 + 图标形态差异保证不会误点。
            */}
            {rt.streaming ? (
              <button className="send-button stop" title="中止本轮执行（Esc）"
                onClick={() => void rt.abort()} aria-label="中止">
                <Square size={16} fill="currentColor" />
              </button>
            ) : (
              <button className="send-button" title="发送" onClick={() => void send()} aria-label="发送">
                <Send size={17} />
              </button>
            )}
          </div>
        </div>
      </div>
      {trustOpen && (
        <TrustPopover
          trust={rt.trust}
          onPick={(t) => { void rt.setTrust(t); setTrustOpen(false); }}
          onClose={() => setTrustOpen(false)}
        />
      )}
      {/* 上下文详情：点 chip 打开，看清楚再决定压不压 */}
      {ctxOpen && <ContextPopover rt={rt} notify={notify} onClose={() => setCtxOpen(false)} />}
    </div>
  );

  if (isHome) {
    return (
      <div className="chat-page">
        <div className="welcome">
          <div className="orb"><CortexAvatar size={58} /></div>
          <h2>你好，Cortex</h2>
          <p>
            {rt.conn === "ready"
              ? "我可以帮你完成任务，从问题解答到复杂的工作流协作。"
              : rt.conn === "unavailable"
                ? "当前在浏览器里预览，Cortex 只在 Electron 窗口中可用。"
                : rt.conn === "error"
                  ? "运行时启动失败，请看下方错误。"
                  : "正在启动 Cortex…"}
          </p>
          <div className="capability-row">
            {CAPABILITY_LIST.map(({ id, label }) => (
              <span key={id} title={CAPABILITY_LIST.find((c) => c.id === id)?.detail}>
                <Sparkles size={13} /> {label}
              </span>
            ))}
          </div>
        </div>

        {rt.error && (
          <div className="startup-error">
            <ShieldAlert size={16} />
            <div><b>Cortex 启动失败</b><span>{rt.error}</span></div>
            <button className="secondary-button" onClick={() => void rt.start()}>重试</button>
          </div>
        )}

        {composer}

        <div className="suggestions">
          <div className="section-title">你可以试试 <span>点击直接发送</span></div>
          <div className="suggestion-grid">
            {SUGGESTIONS.map(({ icon: Icon, tone, title, sub }) => (
              <button className="suggestion-card" key={title} onClick={() => void send(title)}>
                <span className={`suggest-icon ${tone}`}><Icon size={18} /></span>
                <div><b>{title}</b><small>{sub}</small></div>
              </button>
            ))}
          </div>
        </div>

        {activePreset && (
          <div className="preset-hint">
            <Bot size={14} />
            当前配置「{activePreset.name}」：{activeToolCount} 个工具 · {trustLabel}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="chat-page conversation-page">
      <div className="conversation" ref={scrollRef} onScroll={onScroll}>
        {rt.blocks.length === 0 && (
          <EmptyState title="还没有消息" hint="说点什么，Cortex 会真的去执行。" />
        )}
        {/*
          连续的 edit/write 聚合成一张轻卡（对齐 WorkBuddy）。
          单个编辑仍是普通单行；≥2 个连续编辑才成组 —— 这正是
          "一轮里改了同一批文件"的形态，散着排会让人觉得碎。
        */}
        {groupEditBlocks(rt.blocks).map((item) =>
          "group" in item ? (
            <EditGroupCard key={item.key} group={item.group} />
          ) : (
            <BlockView key={item.key} b={item.block} />
          ),
        )}
        {rt.approvals.map((a) => (
          <ApprovalCard
            key={a.id}
            req={a}
            busy={rt.approvalBusy === a.id}
            onDecide={(d) => void rt.decideApproval(a.id, d)}
          />
        ))}
        {rt.retry && (
          <div className="retry-line">
            <RefreshCw size={12} className="spin" />
            第 {rt.retry.attempt}{rt.retry.max ? `/${rt.retry.max}` : ""} 次重试
            {rt.retry.delayMs > 0 ? `（${Math.round(rt.retry.delayMs / 1000)}s 后）` : ""}
            <span className="retry-msg">{rt.retry.message}</span>
          </div>
        )}
        {rt.streaming && (
          <div className="streaming-line"><RefreshCw size={12} className="spin" /> Cortex 正在处理…</div>
        )}
        {/*
          完成自评：只在有问题时出现。
          pass 不渲染 —— 每轮都弹一条"质量没问题"是纯噪音，
          用户需要的是"这次可能有问题"的警报，不是确认。
        */}
        {/*
          完成门禁失败时不与自评重复：门禁更具体（指名哪次调用没成、
          缺什么证据），所以优先显示它；自评的问题列表并入同一条，
          避免出现两条"这次有问题"的提示互相打架。
        */}
        {rt.gate?.decision === "fail" ? (
          <GateNote gate={rt.gate} review={rt.selfReview} />
        ) : (
          rt.selfReview && rt.selfReview.verdict !== "pass" && (
            <SelfReviewNote review={rt.selfReview} />
          )
        )}
        {/* 绕过审计：只在隔离真的可能被绕时出现，不与其他提示重复 */}
        {rt.bypass.length > 0 && <BypassNote findings={rt.bypass} />}
      </div>
      {composer}
    </div>
  );
}

/**
 * 编辑组卡片：标题 + 组内单行 + 实时状态。
 *
 * 视觉上比单行重一点（浅底、圆角），但**远轻于旧的工具卡片** ——
 * 它聚合的是 2~N 行，摊薄后每行成本更低；且只在连续编辑时出现，
 * 不会回到"每个调用一张卡"的割裂老路。
 * 分组逻辑在 `edit-group.ts`（纯函数，可被门禁直接 import 验证）。
 */
function EditGroupCard({ group }: { group: ChatBlock[] }) {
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
          {running ? <RefreshCw size={12} className="spin" /> : <Check size={12} />}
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
        {group.map((b) => <BlockView key={b.id} b={b} />)}
      </div>
    </div>
  );
}

function TrustPopover({ trust, onPick, onClose }: {
  trust: "partial" | "full";
  onPick: (t: "partial" | "full") => void;
  onClose: () => void;
}) {
  return (
    <div className="trust-pop" onMouseLeave={onClose}>
      <button className={`trust-opt ${trust === "partial" ? "current" : ""}`} onClick={() => onPick("partial")}>
        <b>部分信任</b>
        <span>常规操作自动执行，bash / powershell 会被真的阻断。</span>
      </button>
      <button className={`trust-opt ${trust === "full" ? "current" : ""}`} onClick={() => onPick("full")}>
        <b>完全信任</b>
        <span>文件修改和命令自动执行，跳过常规权限确认。</span>
      </button>
      <p className="trust-note">
        部分信任下 bash / powershell 命令会被阻断（它们不受会话目录约束）。
        文件写入始终受会话目录约束。
      </p>
    </div>
  );
}

/**
 * 自评提示条。
 *
 * 视觉上刻意比错误提示**弱**：自评是"可能有问题"，不是"出错了"。
 * 红色会让人以为任务失败，实际答复是可用的。用琥珀色 + 可展开问题列表。
 */
function SelfReviewNote({ review }: {
  review: { confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[] };
}) {
  const [open, setOpen] = useState(false);
  const severe = review.verdict === "fail";
  return (
    <div className={`self-review ${severe ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>
          {severe ? "自评：这个答复可能没做到位" : "自评：发现一些可能的问题"}
        </span>
        <small>置信度 {Math.round(review.confidence * 100)}%</small>
        {review.issues.length > 0 && (open ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
      </button>
      {open && review.issues.length > 0 && (
        <ul className="sr-issues">
          {review.issues.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 完成门禁提示条。
 *
 * 与自评的分工：自评看**答复内容**（说得对不对），门禁看**执行证据**
 * （做没做成）。两者都失败时合并成一条，门禁的失败项在前（更具体）。
 *
 * 用琥珀色而非红色：桌面版是诊断式门禁，不阻断 —— 答复已经给用户了，
 * 这条只是"你可能还想追问一下"的提示。
 */
function GateNote({ gate, review }: {
  gate: { decision: string; failures: string[]; reason: string };
  review: { confidence: number; verdict: string; issues: string[] } | null;
}) {
  const [open, setOpen] = useState(false);
  const extra = review && review.verdict !== "pass" ? review.issues : [];
  const items = [...gate.failures, ...extra];
  return (
    <div className="self-review fail gate">
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>完成度检查：{gate.failures.length} 项未达标</span>
        <small>{gate.reason}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && items.length > 0 && (
        <ul className="sr-issues">
          {items.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 绕过审计提示条。
 *
 * 与自评/门禁的区别：那两条说"这次任务做得怎么样"，这条说
 * **隔离有没有被绕开** —— 用户要做的动作完全不同（改信任级别 /
 * 重置授权），所以单独一条，不合并。
 *
 * 按严重度取色：critical 用红（真的绕过了内网拦截之类），
 * warning 用琥珀（授权累积，属于需要知情而非紧急）。
 */
function BypassNote({ findings }: {
  findings: Array<{ ruleId: string; evidence: string; severity: string; remediation: string }>;
}) {
  const [open, setOpen] = useState(false);
  const critical = findings.some((f) => f.severity === "critical");
  return (
    <div className={`self-review ${critical ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <ShieldAlert size={13} />
        <span>隔离审计：发现 {findings.length} 项需留意</span>
        <small>{critical ? "含严重项" : "信息级"}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && (
        <ul className="sr-issues">
          {findings.map((f) => (
            <li key={f.ruleId}>
              {f.evidence}
              {f.remediation && <em className="sr-fix">建议：{f.remediation}</em>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
