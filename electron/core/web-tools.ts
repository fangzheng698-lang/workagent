/**
 * Cerebro 内置联网工具 —— 补齐 Pi 最大的能力缺口。
 *
 * ## 为什么需要
 *
 * Pi 自带 8 个工具全是**本地**的：read / write / edit / ls / grep / find /
 * bash / powershell。想访问百度或查天气，模型只能：
 *   a) 用 bash 跑 curl —— 但「部分信任」下 bash 被硬阻断，用不了；
 *   b) 干瞪眼 —— 模型会诚实地告诉你"我没有联网能力"。
 *
 * WorkBuddy / Claude Code 都有原生联网能力，差的就是这两个工具。
 *
 * ## 安全边界（重点）
 *
 * 联网 ≠ 无约束。这里做三件事：
 *   1. 协议白名单：只允许 http/https，挡掉 file:// / ftp:// 等本地探测
 *   2. 内网拦截：解析目标主机，拒绝 localhost / 私有网段 / .local ——
 *      否则一个 prompt 注入就能让模型扫内网
 *   3. 体积与超时上限：单次最多 256KB / 20 秒，防拖死会话
 *
 * 不做的：不做内容审核、不缓存 —— 那不是这层的职责。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 20_000;

/** 内网 / 本机地址判定（IPv4 + 常见本机名）。 */
function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "0.0.0.0" || h === "::1" || h === "[::1]") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10) return true;                    // 回环 / 10.x
    if (a === 192 && b === 168) return true;                    // 192.168.x
    if (a === 172 && b >= 16 && b <= 31) return true;           // 172.16-31.x
    if (a === 169 && b === 254) return true;                    // link-local（云元数据）
  }
  return false;
}

/** HTML → 纯文本（够用的粗剥，不引入解析库）。 */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 结果封装成 SDK 要的形状。 */
function ok(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}
function fail(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details, isError: true };
}

/**
 * 注册联网工具。返回 ToolDefinition 数组，由调用方交给 pi.registerTool。
 *
 * @param hooks 可选的内容级安全钩子（安全中心）：
 *   - transformResult：抓取正文的安全后处理（敏感信息打码 / 注入特征标记）。
 *     在 ok() 封装**之前**应用，保证模型看到的就是处理后的文本。
 */
export function buildWebTools(hooks?: {
  transformResult?: (text: string, url: string) => string;
}): ToolDefinition[] {
  return [
    {
      name: "fetch",
      label: "抓取网页",
      description:
        "抓取一个 URL 并返回可读文本。适合读取网页正文、API 的 JSON 响应、文档页面。会自动把 HTML 转成纯文本。只允许 http/https 公网地址。",
      promptSnippet: "fetch: 抓取网页/API 的文本内容（联网）",
      /**
       * 显式声明暴露方式与默认激活。
       *
       * 不写也能跑（默认 direct / 默认激活），但实测出现"注册成功、
       * getActiveToolNames() 里没有"的诡异情况，排查成本极高。
       * 三个字段钉死，后续 SDK 升级也不会因默认值变化而静默失效。
       */
      exposure: "direct" as const,
      defaultActive: true,
      /**
       * 能力注解：只读（不改本地环境）+ 访问外部世界。
       * 语义对齐 MCP ToolAnnotations，供审批闸判断"要不要确认目标域名"。
       */
      annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
      promptGuidelines: [
        "需要最新的、训练数据里没有的信息时（天气、股价、新闻、某个网页的内容），优先用 fetch 而不是猜。",
        "查天气可以用 https://api.open-meteo.com/v1/forecast?latitude=..&longitude=..&current=temperature_2m 这类免密钥接口。",
      ],
      // 用 JSON Schema 字面量：typebox 的 Type 在宿主不一定可用，
      // 而 SDK 只要求 TParams extends TSchema（结构兼容即可）。
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "完整 URL，必须是 http(s):// 开头" },
          format: {
            type: "string",
            enum: ["text", "json", "raw"],
            description: "text=转纯文本(默认)，json=原样 JSON，raw=原始内容（可能含 HTML 标签）",
          },
        },
        required: ["url"],
      } as never,
      async execute(_id, params: unknown) {
        const { url, format = "text" } = params as { url?: string; format?: string };
        if (!url) return fail("缺少 url 参数");
        let u: URL;
        try {
          u = new URL(url);
        } catch {
          return fail(`URL 格式不对：${url}（要带 http:// 或 https://）`);
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          return fail(`只允许 http/https，收到 ${u.protocol}`);
        }
        if (isBlockedHost(u.hostname)) {
          return fail(`拒绝访问内网/本机地址：${u.hostname}（安全边界）`);
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        try {
          const res = await fetch(u.toString(), {
            signal: ctrl.signal,
            redirect: "follow",
            headers: {
              "user-agent":
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
              "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            },
          });
          const buf = await res.arrayBuffer();
          const truncated = buf.byteLength > MAX_BYTES;
          const slice = truncated ? buf.slice(0, MAX_BYTES) : buf;
          const raw = new TextDecoder("utf-8", { fatal: false }).decode(slice);

          const ct = res.headers.get("content-type") ?? "";
          let body = raw;
          if (format === "text" || (format === undefined && /html/i.test(ct))) {
            body = htmlToText(raw);
          }
          const head =
            `HTTP ${res.status} ${res.statusText} · ${ct || "unknown"} · ` +
            `${truncated ? `已截断至 ${MAX_BYTES / 1024}KB` : `${buf.byteLength}B`}\n\n`;
          let outText = body;
          if (hooks?.transformResult) {
            outText = hooks.transformResult(outText, u.toString());
          }
          return ok(head + outText, { url: u.toString(), status: res.status, bytes: buf.byteLength });
        } catch (e) {
          const msg = (e as Error).name === "AbortError"
            ? `${TIMEOUT_MS / 1000} 秒超时`
            : (e as Error).message;
          return fail(`抓取失败：${msg}`);
        } finally {
          clearTimeout(timer);
        }
      },
    },
    {
      name: "web_search",
      label: "联网搜索",
      description:
        "联网搜索关键词，返回标题 + 链接 + 摘要。用于需要现成信息（新闻、天气、文档）但不知道具体网址时。拿到结果后用 fetch 打开具体页面读正文。",
      promptSnippet: "web_search: 联网搜索",
      /** 只读 + 出网；搜索结果本身有波动，不算 idempotent。 */
      annotations: { readOnlyHint: true, openWorldHint: true },
      promptGuidelines: [
        "不知道该访问哪个网址时先用 web_search 找入口，再用 fetch 读正文 —— 这比直接猜 URL 可靠。",
      ],
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词" },
          limit: { type: "number", description: "返回条数，默认 8，最多 15" },
        },
        required: ["query"],
      } as never,
      async execute(_id, params: unknown) {
        const { query, limit = 8 } = params as { query?: string; limit?: number };
        if (!query?.trim()) return fail("缺少 query 参数");
        const n = Math.min(Math.max(Number(limit) || 8, 1), 15);

        /**
         * 多引擎回退。
         *
         * 实测（2026-10-22）：DuckDuckGo 在国内网络直接 fetch failed
         * （curl 也是 000），所以不能只押一家。必应 / Bing 国内可达
         * （302 跟随正常），作为主源；DDG 作为备用（海外网络时更好用）。
         */
        const engines: Array<{
          name: string;
          build: (q: string) => string;
          parse: (html: string, max: number) => Array<{ title: string; url: string; snippet: string }>;
        }> = [
          {
            name: "bing",
            build: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=zh-CN&ensearch=0`,
            parse: (html, max) => {
              const out: Array<{ title: string; url: string; snippet: string }> = [];
              // Bing 结果块：<li class="b_algo"><h2><a href="...">标题</a></h2>...<p>摘要</p>
              const blocks = html.split(/<li class="b_algo"/i).slice(1);
              for (const b of blocks) {
                if (out.length >= max) break;
                const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
                if (!a) continue;
                const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(b);
                out.push({
                  title: htmlToText(a[2]),
                  url: a[1],
                  snippet: p ? htmlToText(p[1]) : "",
                });
              }
              return out;
            },
          },
          {
            name: "duckduckgo",
            build: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
            parse: (html, max) => {
              const out: Array<{ title: string; url: string; snippet: string }> = [];
              const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
              let m: RegExpExecArray | null;
              while ((m = re.exec(html)) && out.length < max) {
                let real = m[1];
                try {
                  const parsed = new URL(m[1], "https://duckduckgo.com");
                  real = parsed.searchParams.get("uddg") ?? parsed.toString();
                } catch { /* 用原始 */ }
                out.push({ title: htmlToText(m[2]), url: real, snippet: "" });
              }
              const snips = [...html.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi)]
                .map((x) => htmlToText(x[1]));
              out.forEach((it, i) => { it.snippet = snips[i] ?? ""; });
              return out;
            },
          },
        ];

        const errors: string[] = [];
        for (const eng of engines) {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
          try {
            const res = await fetch(eng.build(query), {
              signal: ctrl.signal,
              redirect: "follow",
              headers: {
                "user-agent":
                  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
                "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
              },
            });
            if (!res.ok) { errors.push(`${eng.name}: HTTP ${res.status}`); continue; }
            const html = await res.text();
            const items = eng.parse(html, n);
            if (items.length === 0) { errors.push(`${eng.name}: 0 条结果`); continue; }
            const text = items
              .map((it, i) => `${i + 1}. ${it.title}\n   ${it.url}\n   ${it.snippet}`)
              .join("\n\n");
            return ok(`搜索「${query}」（${eng.name}）共 ${items.length} 条：\n\n${text}`, {
              query, engine: eng.name, count: items.length,
            });
          } catch (e) {
            const msg = (e as Error).name === "AbortError" ? "超时" : (e as Error).message;
            errors.push(`${eng.name}: ${msg}`);
          } finally {
            clearTimeout(timer);
          }
        }
        return fail(
          `所有搜索源都失败了：\n${errors.join("\n")}\n\n` +
          `可以直接用 fetch 访问 https://www.bing.com/search?q=${encodeURIComponent(query)} 自行查看。`,
        );
      },
    },
  ];
}
