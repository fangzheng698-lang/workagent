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
import { isPreviewableImage } from "./paste-image";
import { FileText, FolderOpen, Sparkles, SquareTerminal, X } from "lucide-react";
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
      {items.map((s, i) => (
        <button
          key={`${s.kind}-${s.builtin ? "cmd" : "item"}-${s.value}`}
          role="option"
          aria-selected={i === active}
          className={`suggest-row ${i === active ? "active" : ""}`}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => { e.preventDefault(); onPick(s); }}
        >
          <span className="suggest-ic">
            {s.kind === "!" ? <SquareTerminal size={14} />
              : s.kind === "/" ? <Sparkles size={14} />
                : s.value.endsWith("/") ? <FolderOpen size={14} /> : <FileText size={14} />}
          </span>
          <b>{s.label}</b>
          {s.hint ? <small>{s.hint}</small> : null}
        </button>
      ))}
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
  onRunShell: (cmd: string, opts?: { background?: boolean }) => void;
  /** 内置命令：选中即执行（不插入文本）。 */
  onCommand: (name: string) => void;
}) {
  const { value, setValue, textareaRef, skills, files, onRunShell, onCommand } = opts;
  const [state, setState] = useState<{ prefix: Prefix; query: string; caret: number } | null>(null);
  const [active, setActive] = useState(0);

  const items = useMemo<Suggestion[]>(() => {
    if (!state) return [];
    const q = state.query.toLowerCase();
    if (state.prefix === "/") {
      /**
       * 内置命令排在技能之前：它们是"确定能执行"的，
       * 用户敲 `/com` 期望的是压缩，不该被同名技能挤下去。
       */
      const builtins = BUILTIN_COMMANDS
        .filter((c) => !q || c.name.toLowerCase().includes(q))
        .map((c: { name: string; hint: string }) => ({
          value: c.name, label: c.name, hint: c.hint, kind: "/" as Prefix, builtin: true,
        }));
      const skillItems = skills
        .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .slice(0, 40)
        .map((s) => ({ value: s.name, label: s.name, hint: s.description.slice(0, 60), kind: "/" as Prefix }));
      return [...builtins, ...skillItems];
    }
    if (state.prefix === "@") {
      /**
       * 文件候选要**排序**，不能只过滤。
       *
       * 原来 `filter(...).slice(0, 60)` 保留文件树的遍历顺序，于是
       * 输入 `app` 时 `src/components/AppShell/index.tsx` 排在
       * `src/app.ts` 前面，用户想要的 `ChatPage.tsx` 可能落到第 40 位。
       * 排序判据（文件名命中 > 路径命中、前缀 > 中间、短路径优先）
       * 在 `file-candidates.ts`，门禁可直接 import 验证。
       */
      return rankFileCandidates(files, q, 60).map((r) => ({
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
      }));
    }
    return [];
  }, [state, skills, files]);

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
export function AttachmentBar({ files, onRemove }: { files: string[]; onRemove: (f: string) => void }) {
  if (files.length === 0) return null;
  return (
    <div className="attach-bar">
      {files.map((f) => (
        <span className={`attach-chip${isPreviewableImage(f) ? " is-img" : ""}`} key={f} title={f}>
          {isPreviewableImage(f) ? (
            <img
              className="attach-thumb"
              src={`file://${f}`}
              alt=""
              /* 加载失败就退回文件图标 —— 不留破图 */
              onError={(e) => {
                const img = e.currentTarget;
                img.style.display = "none";
                img.nextElementSibling?.removeAttribute("hidden");
              }}
            />
          ) : null}
          {isPreviewableImage(f) ? null : <FileText size={12} className="attach-ic" />}
          {f.split("/").pop()}
          <button onClick={() => onRemove(f)} title="移除"><X size={11} /></button>
        </span>
      ))}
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

/** 拖拽/粘贴进来的文件 → 本地路径。Electron 的 File 对象带 path 字段。 */
export function filePathOf(file: File): string {
  const anyFile = file as unknown as { path?: string };
  return anyFile.path ?? "";
}

/** 让 textarea 跟随内容自动长高（上限 8 行，再多就滚动）。 */
export function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement>, value: string) {
  const raf = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      el.style.height = "auto";
      const line = 22;
      el.style.height = `${Math.min(el.scrollHeight, line * 8)}px`;
    });
    return () => cancelAnimationFrame(raf.current);
  }, [value, ref]);
}
