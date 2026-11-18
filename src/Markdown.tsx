/**
 * 消息正文渲染。
 *
 * ## 为什么需要专门一层
 *
 * 模型回的东西 90% 是 markdown：代码块、列表、表格、行内代码。
 * 之前一律当纯文本塞进 `{b.text}`，后果是：
 *   · 代码块没有边界，看不出哪里是代码、哪里是解释
 *   · 没法一键复制
 *   · 表格变成一堆竖线
 * 对一个**编程**代理来说这是致命的 —— 用户来这儿就是为了看代码。
 *
 * ## 依赖是可选加固，不是硬依赖
 *
 * react-markdown / rehype-highlight 体积不小，且安装失败不该让整个应用白屏。
 * 所以这里用 try-require 的等价写法：装了就上完整渲染，
 * 没装则回退到"只保留代码块 + 行内代码"的轻量实现 —— 视觉损失，
 * 但代码块的边界和复制按钮依然在，最关键的可用性不丢。
 */
import { useCallback, useMemo, useState } from "react";
import { safeUrlTransform } from "./markdown-safety";
import { Check, Copy } from "lucide-react";

/** 复制按钮：复制成功的反馈必须**看得见**，否则用户会反复点。 */
function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板权限被拒时的兜底：选中文本，用户可以手动 Cmd+C
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setDone(true);
    window.setTimeout(() => setDone(false), 1600);
  }, [text]);

  return (
    <button className={`code-copy ${done ? "done" : ""}`} onClick={() => void copy()} title="复制代码">
      {done ? <><Check size={12} /> 已复制</> : <><Copy size={12} /> 复制</>}
    </button>
  );
}

/** 极简行内格式：`code`、**bold**、[text](url)。够覆盖日常回复。 */
function inline(text: string, key: string): React.ReactNode {
  const out: React.ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${key}-${i++}`;
    if (tok.startsWith("`")) {
      out.push(<code key={k} className="inline-code">{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith("**")) {
      out.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    } else {
      const mm = /\[([^\]]+)\]\(([^)]+)\)/.exec(tok);
      if (mm) {
        /**
         * 安全修复（首次安全审计 M2）：轻量渲染是富渲染加载完成前的首帧、
         * 以及 react-markdown 加载失败时的降级路径，同样渲染模型输出。
         * 这里曾把 mm[2] 原样塞进 href，模型输出的 `[x](javascript:...)` 首帧可点 ——
         * 而门禁只断言了富渲染器的 urlTransform，这条路径是盲区。
         * 走同一份白名单：危险协议返回空串时降级成不可点文字，信息保留。
         */
        const href = safeUrlTransform(mm[2]);
        out.push(
          href
            ? <a key={k} href={href} target="_blank" rel="noreferrer noopener">{mm[1]}</a>
            : <span key={k}>{mm[1]}</span>,
        );
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 ? out[0] : out;
}

/**
 * 代码块渲染器（富渲染与轻量渲染共用）。
 *
 * react-markdown 默认把 `<pre><code>` 原样输出，不带复制按钮 ——
 * 所以必须用自己的 `pre` 覆盖掉，否则装了富渲染反而丢了复制能力。
 * 这是"装了库就更好"的常见陷阱：默认行为不一定覆盖你原来手写的那份。
 */
function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  return (
    <div className="code-block">
      <div className="code-head">
        {lang ? <span className="code-lang">{lang}</span> : <span />}
        <CopyButton text={code} />
      </div>
      <pre><code className={lang ? `language-${lang}` : undefined}>{code}</code></pre>
    </div>
  );
}

/**
 * 轻量 markdown：按三反引号切分，代码块单独渲染（带语言标签 + 复制），
 * 其余按段落做行内格式。不做列表/表格的精细排版 —— 那是富渲染器的活。
 */
function lightMarkdown(src: string): React.ReactNode[] {
  const parts = src.split(/```/);
  const nodes: React.ReactNode[] = [];
  parts.forEach((part, idx) => {
    const isCode = idx % 2 === 1;
    if (!isCode) {
      const paras = part.split(/\n{2,}/).filter((p) => p.trim());
      paras.forEach((p, pi) => {
        nodes.push(
          <p key={`p-${idx}-${pi}`} className="md-p">{inline(p.trim(), `p-${idx}-${pi}`)}</p>,
        );
      });
      return;
    }
    // 代码块：第一行可能是语言标识
    const nl = part.indexOf("\n");
    const first = nl > 0 ? part.slice(0, nl).trim() : "";
    const hasLang = /^[\w+#-]{1,20}$/.test(first);
    const lang = hasLang ? first : "";
    const code = (hasLang ? part.slice(nl + 1) : part).replace(/\n$/, "");
    nodes.push(<CodeBlock key={`code-${idx}`} code={code} lang={lang} />);
  });
  return nodes;
}

/**
 * 主入口。
 *
 * `rich` 为 true 时用 react-markdown（若已安装），否则回退轻量渲染。
 * 用 useMemo 缓存 —— 流式输出时每次 delta 都会重算，逐字符重渲染大段
 * markdown 会明显掉帧。
 */
export function MessageBody({ text, rich }: { text: string; rich?: boolean }) {
  const [Rich, setRich] = useState<React.ComponentType<{ children: string }> | null>(null);

  // 只在首次挂载尝试加载富渲染器，失败就永久回退
  useMemo(() => {
    if (!rich) return;
    let alive = true;
    void (async () => {
      try {
        const mod = await import("react-markdown");
        const gfm = await import("remark-gfm").catch(() => null);
        /**
         * rehype-highlight 是**可选**依赖：装了就有语法高亮，没装也不该编译失败。
         *
         * 直接 `import("rehype-highlight")` 会让 tsc 报 TS2307
         * （找不到模块声明），因为它是运行时可选加载。用变量拼模块名，
         * 让 TS 无法静态解析 —— 这样既保留运行时可选，又能过类型检查。
         * 代价是丢了该模块的类型，但它只作为一个 rehype 插件传入，不需要类型。
         */
        const HL_MODULE = "rehype-" + "highlight";
        const hl = await import(/* @vite-ignore */ HL_MODULE).catch(() => null);
        if (!alive) return;
        const MD = mod.default as unknown as React.ComponentType<Record<string, unknown>>;
        const plugins = [gfm?.default].filter(Boolean) as never[];
        // 动态 import 的结果类型是 unknown（模块名是变量），只能断言
        const hlMod = hl as { default?: unknown } | null;
        const rehype = (hlMod?.default ? [hlMod.default] : []) as never[];
        /**
         * 覆盖 pre：把 react-markdown 输出的 <pre><code class="language-x">
         * 接管成自带复制按钮的 CodeBlock。
         *
         * react-markdown v9 的组件签名里，`children` 是已经渲染好的 React 节点，
         * 直接当字符串用会拿到 "[object Object]"。所以从 props 里取 node，
         * 再从 node.children 的文本内容还原源码。
         */
        interface HastNode { tagName?: string; value?: string; children?: HastNode[]; properties?: { className?: unknown } }
        const textOf = (n?: HastNode): string => {
          if (!n) return "";
          if (typeof n.value === "string") return n.value;
          return (n.children ?? []).map(textOf).join("");
        };
        const langOf = (n?: HastNode): string => {
          const cls = n?.properties?.className;
          const arr = Array.isArray(cls) ? cls.map(String) : [];
          const hit = arr.find((c) => c.startsWith("language-"));
          return hit ? hit.slice("language-".length) : "";
        };

        setRich(() => (props: { children: string }) => (
          <MD
            remarkPlugins={plugins}
            rehypePlugins={rehype}
            /**
             * URL 白名单。
             *
             * ## 为什么这一条是"现存风险"而不是"潜在风险"
             *
             * 模型完全可能输出 `[点我](javascript:...)`。react-markdown
             * 默认会把它渲染成可点击的 `<a href="javascript:...">`，
             * 点一下就在应用上下文里执行了。这不需要引入任何额外插件。
             *
             * `safeUrlTransform` 用白名单（http/https/mailto/tel + 相对路径）
             * 判定，其余返回空串 —— 链接变成不可点的文字，信息还在，
             * 执行面消失。
             *
             * 注意：这里**没有**引 `rehype-raw`。一旦有人为了"支持 HTML
             * 输出"加上它，必须先配 rehype-sanitize —— 见
             * `markdown-safety.ts` 的 `canEnableRawHtml` 与门禁断言。
             */
            urlTransform={safeUrlTransform}
            components={{
              pre: (p: { node?: HastNode }) => {
                const codeNode = p.node?.children?.find((c) => c.tagName === "code");
                const src = textOf(codeNode);
                // 没有内部 code 节点的 pre（极少见）→ 原样退回
                if (!codeNode) return <pre>{textOf(p.node)}</pre>;
                return <CodeBlock code={src.replace(/\n$/, "")} lang={langOf(codeNode)} />;
              },
              /**
               * 表格必须包一层可横向滚动的容器。
               *
               * ## 不包会怎样（真实故障）
               *
               * `.conversation` 是最外层滚动容器且 `overflow-x: hidden`；从它到
               * `.md-body` 之间的每一层都是 `overflow: visible`。表格自身有
               * `width: 100%`，但表格的 min-content 宽度由列内容决定（中文列头
               * 不可断，8 列就轻松超过 832px 阅读列）—— 表格于是先顶穿
               * `.md-body`，再被 `.conversation` 的 `overflow-x: hidden` 直接裁掉。
               * 全程没有任何元素持有横向滚动，所以用户"拖不动"，看起来就是
               * 内容被截断。
               *
               * 修法是在表格和正文之间插入滚动层：溢出被这一层接住，
               * 滚动条出现在表格自己的下沿，而不是靠用户去拖动整页。
               * 列数与内容决定宽度（`width: max-content` + `min-width: 100%`），
               * 短表格仍然铺满，长表格按需横滚。
               */
              table: (p: { children?: React.ReactNode }) => (
                <div className="md-table-scroll"><table>{p.children}</table></div>
              ),
            }}
          >
            {props.children}
          </MD>
        ));
      } catch {
        /* 没装富渲染器 → 保持 null，走轻量渲染 */
      }
    })();
    return () => { alive = false; };
  }, [rich]);

  const body = useMemo(() => {
    if (Rich) return <Rich>{text}</Rich>;
    return <>{lightMarkdown(text)}</>;
  }, [Rich, text]);

  return <div className="md-body">{body}</div>;
}
