/**
 * 输入框的前缀交互：`@` 引用文件、`/` 使用技能、`!` 执行 shell。
 *
 * ## 为什么单独一个文件
 *
 * 这三件事的共同点是"在输入框里打一个字就弹出候选/切换语义"，
 * 共享同一套键盘导航逻辑（上下选择、Enter 确认、Esc 关闭）。
 * 塞进 ChatPage 会让那个组件变成 400 行、五种职责的怪物。
 *
 * ## 铁律：有交互就必须真能用
 *
 * 之前 placeholder 写着这三个前缀但一行实现都没有 —— 那是最坏的一种"假功能"：
 * 用户照着提示敲，什么都不发生，还以为是自己敲错了。
 * 所以这里的每个分支都必须打到真实能力（真实文件树 / 真实技能列表 / 真实子进程）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { rankFileCandidates } from "./file-candidates";
import { attachmentKind } from "./attachment-note";
import { isPreviewableImage } from "./paste-image";
import { Bot, FileText, FolderOpen, Sparkles, SquareTerminal, X } from "lucide-react";
import type { SkillInfo } from "./bridge";
import { detectBackgroundShell } from "./modes";
import { THINKING_LEVELS } from "./slash-commands";

/** 触发候选列表的三种前缀。 */
export type Prefix = "@" | "/" | "!";

/**
 * 内置命令 —— 与技能的区别是**立刻执行，不插入文本**。
 *
 * `/` 前缀原本只映射技能列表（技能名会被插进输入框，靠模型去理解），
 * 于是 `/compact` 敲下去什么都不发生：列表里根本没有它，
 * 而输入框里留着一段模型看不懂的文本。有交互就必须真能用，
 * 所以内置命令单独一档，选中即执行。
 */
export const BUILTIN_COMMANDS: Array<{ name: string; hint: string }> = [
  { name: "compact", hint: "压缩上下文，腾出窗口空间" },
  { name: "undo", hint: "撤销最近一次成功的文件改动" },
  { name: "rewind", hint: "回退到某个检查点（文件 / 对话 / 两者）" },
  { name: "expert", hint: "切换专家：/expert 列出，/expert <名字> 切换，/expert coding 回底座" },
  ...THINKING_LEVELS.map((level) => ({
    name: `thinking ${level}`,
    hint: `本会话思考档位切到 ${level}`,
  })),
];

export interface Suggestion {
  /** 选中后要插入文本（或直接执行）的值。 */
  value: string;
  label: string;
  hint?: string;
  kind: Prefix;
  /** 内置命令：选中即执行，不插入文本。 */
  builtin?: boolean;
  /** 专家候选：选中即切换（onPickExpert），不插入文本。 */
  expert?: boolean;
  /** 分组标题（只用于渲染，不可选中——useMemo 里不产这种项，组头由 SuggestionPop 按组界绘制）。 */
  group?: "cmd" | "skill" | "expert";
}

/**
 * 从输入内容推断当前是否处于"前缀补全"状态。
 *
 * 判据：光标所在行的**第一个非空白字符**是前缀，且光标到行首之间没有空格
 * （有空格说明前缀已经结束了，比如 "看下 @src/a.ts 这个文件"）。
 */
export function detectPrefix(text: string, caret: number): { prefix: Prefix; query: string; background?: boolean } | null {
  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  const line = before.slice(lineStart);
  const trimmedStart = line.replace(/^\s+/, "");
  const first = trimmedStart[0];
  if (first !== "@" && first !== "/" && first !== "!") return null;
  /**
   * `!!` = 后台执行（`!` 的同一键连按，学习成本最低）。
   *
   * 只在**紧邻**时判后台：`! !ls` 的第一个 `!` 在 shell 里是历史展开，
   * 要求紧邻才能让语义不含糊（详见 modes.ts 的 detectBackgroundShell）。
   */
  const background = first === "!" && trimmedStart[1] === "!";
  const rest = trimmedStart.slice(background ? 2 : 1);
  // 前缀后面不能再有空格（`!` / `!!` 例外：整行都是命令）
  if (first !== "!" && /\s/.test(rest)) return null;
  return { prefix: first as Prefix, query: rest, background };
}

/** 把候选列表画在输入框上方。 */
/** 分组标题：让用户一眼知道候选的类别（命令能执行 / 技能交给模型 / 专家是切换身份）。 */
const GROUP_LABEL: Record<string, string> = {
  cmd: "系统命令",
  skill: "技能",
  expert: "专家",
};

export function SuggestionPop({
  items, active, onPick, onHover, emptyHint,
}: {
  items: Suggestion[];
  active: number;
  onPick: (s: Suggestion) => void;
  onHover: (i: number) => void;
  emptyHint?: string;
}) {
  if (items.length === 0) {
    return emptyHint ? <div className="suggest-pop"><div className="suggest-empty">{emptyHint}</div></div> : null;
  }
  return (
    <div className="suggest-pop" role="listbox">
      {items.map((s, i) => {
        /**
         * 组头绘制：本项带 group 且与上一项不同 → 先画一行组标题。
         * 只对"确定有组"的候选生效；文件候选（无 group）不画头，
         * 避免单文件命中时弹层里孤零零挂个「文件」标题。
         */
        const groupChanged = s.group != null && (i === 0 || items[i - 1].group !== s.group);
        const groupLabel = s.group ? GROUP_LABEL[s.group] || s.group : "";
        return (
          <div key={`${s.kind}-${s.builtin ? "cmd" : s.expert ? "expert" : "item"}-${s.value}`}>
            {groupChanged && groupLabel && <div className="suggest-group">{groupLabel}</div>}
            <button
              role="option"
              aria-selected={i === active}
              className={`suggest-row ${i === active ? "active" : ""}`}
              onMouseEnter={() => onHover(i)}
              onMouseDown={(e) => { e.preventDefault(); onPick(s); }}
            >
              <span className="suggest-ic">
                {s.kind === "!" ? <SquareTerminal size={14} />
                  : s.kind === "/" ? <Sparkles size={14} />
                    : s.expert ? <Bot size={14} />
                      : s.value.endsWith("/") ? <FolderOpen size={14} /> : <FileText size={14} />}
              </span>
              <b>{s.label}</b>
              {s.hint ? <small>{s.hint}</small> : null}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 前缀交互的完整状态机。
 *
 * 返回：
 *   · pop        要渲染的候选弹层（null 表示不显示）
 *   · onKeyDown  输入框按键处理（返回 true 表示已消费，外层不要再处理）
 *   · onInput    输入变化时重算候选
 *   · insert     选中的插入行为
 */
export function usePrefixComposer(opts: {
  value: string;
  setValue: (v: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  skills: SkillInfo[];
  files: string[];
  /**
   * 专家列表（@ 前缀第二候选组）。空数组 = 设置未加载，@ 只出文件。
   * 选中专家走 onPickExpert 即执行（切换专家），不插入文本。
   */
  experts?: Array<{ id: string; name: string; desc: string; tone?: string; isBase?: boolean }>;
  onPickExpert?: (id: string) => void;
  onRunShell: (cmd: string, opts?: { background?: boolean }) => void;
  /** 内置命令：选中即执行（不插入文本）。 */
  onCommand: (name: string) => void;
}) {
  const { value, setValue, textareaRef, skills, files, experts = [], onPickExpert, onRunShell, onCommand } = opts;
  const [state, setState] = useState<{ prefix: Prefix; query: string; caret: number } | null>(null);
  const [active, setActive] = useState(0);

  const items = useMemo<Suggestion[]>(() => {
    if (!state) return [];
    const q = state.query.toLowerCase();
    if (state.prefix === "/") {
      /**
       * 内置命令排在技能之前：它们是"确定能执行"的，
       * 用户敲 `/com` 期望的是压缩，不该被同名技能挤下去。
       * 每项带 group 标记 —— SuggestionPop 按组界画「系统命令 / 技能」
       * 分组标题，用户一眼知道这条候选是能直接执行的命令还是交给模型的技能。
       */
      const builtins = BUILTIN_COMMANDS
        .filter((c) => !q || c.name.toLowerCase().includes(q))
        .map((c: { name: string; hint: string }) => ({
          value: c.name, label: c.name, hint: c.hint, kind: "/" as Prefix, builtin: true, group: "cmd" as const,
        }));
      const skillItems = skills
        .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .slice(0, 40)
        .map((s) => ({ value: s.name, label: s.name, hint: s.description.slice(0, 60), kind: "/" as Prefix, group: "skill" as const }));
      return [...builtins, ...skillItems];
    }
    if (state.prefix === "@") {
      /**
       * @ 现在有两类候选：**专家**（选中即切换）与文件（选中即引用）。
       *
       * 为什么把专家挂进 @ 而不是新造前缀：@ 的语义本来就是"把某个
       * 东西带进这轮对话"—— 引文件是把内容带进来，切专家是把能力
       * 带进来。用户心智一致（@ 之后选目标），不用记第二个符号。
       * 专家排文件之前：它是会话级决策，比单次文件引用更高频。
       */
      const q = state.query;
      const expertItems = experts
        .filter((e) => !q || e.name.toLowerCase().includes(q) || e.desc.toLowerCase().includes(q))
        .slice(0, 8)
        .map((e) => ({
          value: e.id,
          label: e.name,
          hint: (e.isBase ? "[底座] " : "") + e.desc.slice(0, 52),
          kind: "@" as Prefix,
          expert: true,
          group: "expert" as const,
        }));
      return [
        ...expertItems,
        ...rankFileCandidates(files, q, 60).map((r) => ({
          value: r.path,
          label: r.path,
          /**
           * hint 只在"命中文件名"时补上目录，帮用户确认是哪个同名文件；
           * 命中路径时 label 已经包含目录，再补就重复了。
           */
          ...(r.hitIn === "base" && r.base !== r.path
            ? { hint: r.path.slice(0, r.path.length - r.base.length - 1) }
            : {}),
          kind: "@" as Prefix,
        })),
      ];
    }
    return [];
    /**
     * experts 必须进依赖：设置是异步加载的，首渲染时 experts=[]（空数组
     * 引用稳定），漏了它 items 会**永远停在空专家列表**——@ 唤不起专家
     * （用户实测抓到）。skills/files 同理是异步载入，但它们当时已在。
     */
  }, [state, skills, files, experts]);

  const recompute = (next: string, caret: number) => {
    const d = detectPrefix(next, caret);
    setState(d ? { ...d, caret } : null);
    setActive(0);
  };

  const insert = (s: Suggestion) => {
    const ta = textareaRef.current;
    const caret = ta?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const lineStart = before.lastIndexOf("\n") + 1;
    const after = value.slice(caret);

    if (s.kind === "!") {
      /* `!` / `!!` 不插入，直接执行整行命令；`!!` 走后台。 */
      const line = value.slice(lineStart).trim();
      const bg = detectBackgroundShell(line);
      onRunShell(bg.command || line.replace(/^!\s*/, "").trim(), { background: bg.isBackground });
      setValue("");
      setState(null);
      return;
    }

    /** 专家候选：选中即切换（不插入文本），与内置命令同一执行语义。 */
    if (s.expert) {
      onPickExpert?.(s.value);
      setValue("");
      setState(null);
      return;
    }

    /** 内置命令同样是"执行而非插入" —— 留一串 `/compact` 在输入框里没有意义。 */
    if (s.builtin) {
      onCommand(s.value);
      setValue("");
      setState(null);
      return;
    }

    // `@` / `/` 替换掉整段前缀查询，光标落在插入内容之后
    const replaced = `${value.slice(0, lineStart)}${s.kind}${s.value} ${after}`;
    setValue(replaced);
    setState(null);
    window.setTimeout(() => {
      const pos = lineStart + 1 + s.value.length + 1;
      ta?.focus();
      ta?.setSelectionRange(pos, pos);
    }, 0);
  };

  /** 返回 true 表示这次按键已被弹层消费。 */
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!state) {
      // ! 前缀：整行是命令，Enter 直接执行
      const caret = e.currentTarget.selectionStart ?? value.length;
      const d = detectPrefix(value, caret);
      if (d?.prefix === "!" && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        /* `!!` = 后台；`!` = 前台。区分在 detectPrefix 里做（紧邻判定）。 */
        const { command } = detectBackgroundShell(value);
        if (command) { onRunShell(command, { background: d.background === true }); setValue(""); }
        return true;
      }
      return false;
    }
    if (e.key === "Escape") { e.preventDefault(); setState(null); return true; }
    /**
     * `!` / `!!` 前缀：整行是 shell 命令，Enter 直接执行（`!!` 走后台）。
     *
     * ★ 必须放在 items 空判之前：`!` 前缀的候选列表恒为空数组
     * （shell 命令没有补全），先判空就会 return false 漏到普通发送——
     * 用户实测抓到过：`!! sleep 120` 被整句发给模型当代办执行。
     */
    if (state.prefix === "!" && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const bg = detectBackgroundShell(value);
      const cmd = (bg.command || value.trim().replace(/^!+\s*/, "")).trim();
      if (cmd) {
        onRunShell(cmd, { background: bg.isBackground });
        setValue("");
        setState(null);
      }
      return true;
    }
    if (items.length === 0) return false;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => (i + 1) % items.length); return true; }
    if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => (i - 1 + items.length) % items.length); return true; }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      insert(items[Math.min(active, items.length - 1)]);
      return true;
    }
    return false;
  };

  const pop = state ? (
    <SuggestionPop
      items={items}
      active={active}
      onPick={insert}
      onHover={setActive}
      emptyHint={
        state.prefix === "/"
          ? "没有可用的技能：在会话目录的 .pi/skills 或用户 agentDir/skills 下放 SKILL.md"
          : state.prefix === "@"
            ? "工作区里还没有文件"
            : undefined
      }
    />
  ) : null;

  return { pop, onKeyDown, recompute, state };
}

/**
 * 附件条：显示已选文件，可单独移除。
 *
 * ## 图片要显示缩略图，不是文件名
 *
 * 粘了截图之后显示 `paste-1792938000000.png` 是完全无用的信息 ——
 * 用户记不住也没法确认是不是那张。缩略图让他一眼看出"对，就是这张"，
 * 粘错了也能立刻发现。
 *
 * 只对**看起来是图片的路径**尝试预览（`isPreviewableImage`）。
 * 普通文件路径不变，仍显示文件名 —— 对不存在的远端路径尝试加载
 * 会得到一个破图图标，比不显示更糟。
 *
 * 用 `file://` 加载：这是 Electron 渲染进程，本地绝对路径能直接读。
 * 浏览器预览下会失败，所以 `onError` 要降级回文件名（不显示破图）。
 */
/**
 * 悬停时把被截断的文件名滑到头。
 *
 * 卡片宽度是固定的（长名字必须截断，否则一行塞不下几个附件）。
 * 悬停时不弹 tooltip、也不把卡片撑宽——撑宽会把旁边的卡片挤走，
 * 鼠标一离开又缩回来，附件条会抖。改成名字自己在卡片里往左滑：
 * 滑动量 = 溢出的那一段，滑完刚好看到结尾，卡片外框不动。
 */
function slideName(el: HTMLElement, on: boolean) {
  const clip = el.querySelector<HTMLElement>(".attach-name");
  const track = clip?.firstElementChild as HTMLElement | null;
  if (!clip || !track) return;
  if (!on) {
    track.style.transform = "";
    return;
  }
  /* 溢出量按内层全文宽减外层可视宽。外层自己带省略号，量它的 scrollWidth 永远等于 clientWidth。 */
  const overflow = track.scrollWidth - clip.clientWidth;
  if (overflow > 4) track.style.transform = `translateX(-${overflow}px)`;
}

export function AttachmentBar({
  files, dirs, onRemove, onOpen,
}: {
  files: string[];
  /** 哪些路径是目录。不传就不标 DIR——宁可少标，不能把文件标成目录。 */
  dirs?: string[];
  onRemove: (f: string) => void;
  /** 点卡片在右侧打开预览。目录没有可看的正文，不传就不响应。 */
  onOpen?: (f: string) => void;
}) {
  if (files.length === 0) return null;
  const dirSet = new Set(dirs ?? []);
  return (
    <div className="attach-bar">
      {files.map((f) => {
        const name = f.split("/").pop() || f;
        const isDir = dirSet.has(f);
        const preview = !isDir && isPreviewableImage(f);
        return (
          <span
            className={`attach-chip${preview ? " is-img" : ""}${onOpen && !isDir ? " openable" : ""}`}
            key={f}
            title={onOpen && !isDir ? `在右侧打开 ${name}` : f}
            onMouseEnter={(e) => slideName(e.currentTarget, true)}
            onMouseLeave={(e) => slideName(e.currentTarget, false)}
            onClick={() => { if (!isDir) onOpen?.(f); }}
          >
            {preview ? (
              <img
                className="attach-thumb"
                src={`file://${f}`}
                alt=""
                /* 加载失败就退回类型角标 —— 不留破图 */
                onError={(e) => {
                  const img = e.currentTarget;
                  img.style.display = "none";
                  img.nextElementSibling?.removeAttribute("hidden");
                }}
              />
            ) : null}
            <span className={`attach-kind k-${attachmentKind(f, isDir).toLowerCase()}`} hidden={preview || undefined}>
              {isDir ? <FolderOpen size={13} /> : <FileText size={13} />}
              <em>{attachmentKind(f, isDir)}</em>
            </span>
            {/*
              文件名必须**单独一层**，不能是裸文本节点。
              chip 是 flex 容器、宽度固定 + overflow: hidden：
              文件名作为匿名文本节点时 text-overflow 不生效，长名字会把
              删除按钮顶出卡片。包一层之后省略号正常；悬停时这一层整体
              平移，卡片外框和删除按钮都不动。
            */}
            <span className="attach-name"><span>{name}</span></span>
            <button
              onClick={(e) => { e.stopPropagation(); onRemove(f); }}
              title="移除"
              aria-label={`移除附件 ${name}`}
            >
              <X size={11} />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/** 把文件树拍平成 "相对路径" 列表，供 `@` 补全用。 */
export function flattenFiles(
  nodes: Array<{ name: string; kind: "dir" | "file"; children?: unknown }> | undefined,
  prefix = "",
): string[] {
  if (!nodes) return [];
  const out: string[] = [];
  for (const n of nodes) {
    const p = prefix ? `${prefix}/${n.name}` : n.name;
    if (n.kind === "file") out.push(p);
    else {
      out.push(`${p}/`);
      out.push(...flattenFiles(n.children as typeof nodes, p));
    }
  }
  return out;
}

/**
 * 拖拽/粘贴进来的文件 → 本地绝对路径。
 *
 * ## 为什么不能直接读 `file.path`
 *
 * 那段写法（`(file as any).path`）**在 Electron ≥ 32 上恒为 undefined** ——
 * 非标准的 `File.path` 扩展已被移除（官方 breaking change，替代品是
 * 只能跑在 preload 里的 `webUtils.getPathForFile`）。于是拖进来的文件
 * 全被 `filter(Boolean)` 丢掉：虚线框会闪一下，附件条什么都没加。
 *
 * 这类缺陷最难查：不报错、不抛异常，只是"没反应"。用户会以为是拖拽
 * 没实现，实际是实现了但拿不到路径。
 *
 * 现在走 `window.cerebro.pathsForFiles`（preload 里的 webUtils 代理）。
 * 目录也返回目录路径，所以拖文件夹同样成立。
 *
 * 浏览器预览下没有桥接，返回空串——那时本来也没有本地路径的概念。
 */
export function filePathOf(file: File): string {
  return filePathOfMany([file])[0] ?? "";
}

/**
 * 批量版：一次 IPC 拿回全部路径（拖多选时不逐个往返）。
 *
 * 顺序与入参严格对应，调用方可以用下标对齐。
 */
export function filePathOfMany(files: File[]): string[] {
  if (!files.length) return [];
  const bridge = typeof window !== "undefined" ? window.cerebro : undefined;
  if (bridge?.pathsForFiles) {
    try {
      const out = bridge.pathsForFiles(files);
      if (Array.isArray(out) && out.length === files.length) return out;
    } catch {
      /* 桥接异常不该让整个拖拽失败：降级到下面逐条尝试 */
    }
  }
  /* 兜底：极老的 Electron 才有 File.path，保留一条退路而不是直接空串 */
  return files.map((f) => (f as unknown as { path?: string }).path ?? "");
}

/**
 * 拖进来的一批 `File` → 去重后的路径列表。
 *
 * 用于 onDrop / onPaste 这类"一次来一批"的场景。空串（拿不到路径的
 * 纯内存 Blob）会被滤掉。
 */
export function pathsFromFiles(files: File[]): string[] {
  return [...new Set(filePathOfMany(files).filter(Boolean))];
}

/**
 * 判断拖进来的一批条目里，哪些是**目录**。
 *
 * ## 为什么要单独判
 *
 * 目录在路径字符串上没有任何标记（不像 URL 有结尾斜杠）。不分清的话，
 * 模型看到 `/Users/qz/Projects` 会直接 `read` 它 —— read 只吃文件，
 * 必然报错，白烧一轮。标出来才能说"这是目录，先 ls"。
 *
 * ## 为什么用 webkitGetAsEntry
 *
 * `DataTransferItem.webkitGetAsEntry()` 是 Chromium 给的真实条目类型，
 * 拖目录时 `isDirectory === true`。`dataTransfer.files` 里的 `File` 只能
 * 看出 size/type，判不了目录（目录的 type 是空串，但空串也可能是普通
 * 无后缀文件，不能反推）。
 *
 * ## 为什么传 expected 而不是路径数组
 *
 * 调用方拿到的路径通常**已经去重**（同一文件拖两次只剩一条），而
 * `items` 是原始条目列表。两者长度一错位，标记就会张冠李戴（把 A
 * 的"是目录"贴到 B 上）。所以这里只比对**原始条目数**，返回与
 * `items` 同序的布尔数组，由调用方用未去重的路径去对齐。
 *
 * @param expected 原始条目个数（通常是 `dataTransfer.files.length`）。
 *                 对不上就返回空数组 —— **不猜**，宁可少标一句也别标错。
 */
export function dirFlagsFromItems(items: DataTransferItemList | undefined, expected: number): boolean[] {
  if (!items || items.length !== expected) return [];
  const out: boolean[] = [];
  for (const it of Array.from(items)) {
    try {
      const entry = it.webkitGetAsEntry?.();
      out.push(Boolean(entry && entry.isDirectory));
    } catch {
      out.push(false);
    }
  }
  return out;
}

/**
 * 让 textarea 跟随内容自动长高。
 *
 * 上限 6 行（132px）。再高就在输入框里滚，不能把消息区顶出视口 ——
 * 用户粘贴长补充时，输入框曾经能长到 320px，和上面的插话气泡叠在一起
 * 就把整页占满了。
 */
export function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement>, value: string) {
  const raf = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      el.style.height = "auto";
      const line = 22;
      el.style.height = `${Math.min(el.scrollHeight, line * 6)}px`;
    });
    return () => cancelAnimationFrame(raf.current);
  }, [value, ref]);
}
