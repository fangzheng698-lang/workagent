/**
 * 右侧「预览」只展示本机会话正在生成的本地页面。
 *
 * 不是浏览器。外网、局域网、file:// 一律不进这个面板 ——
 * 否则一个工具输出里的链接就能把任意站点嵌进应用。
 *
 * 识别来源只有两类，都来自真实文本，不猜端口：
 *   1. 工具参数 / 工具结果里出现的 http:// 回环地址
 *   2. 助手正文里出现的同样地址
 */

export interface PreviewTarget {
  url: string;
  /** 给顶栏看的短地址，去掉协议。 */
  label: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** 只接受回环主机 + 明确端口。缺端口、带用户信息、非 http 都拒绝。 */
export function loopbackPreviewUrl(raw: string): string | null {
  const text = raw.trim().replace(/[)\]}>"',，。；;]+$/g, "");
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK.has(host)) return null;
  if (!parsed.port) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return parsed.toString();
}

const URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s<>"'）)]*/gi;

const API_PATH = /\/(?:api|openapi|swagger|graphql|health|metrics|status)(?:\/|$)/i;

/** 接口地址不是页面。同端口有根页面时，预览改看根页面。 */
export function preferPageUrl(raw: string): string {
  const url = loopbackPreviewUrl(raw);
  if (!url) return raw;
  const parsed = new URL(url);
  if (!API_PATH.test(parsed.pathname)) return url;
  parsed.pathname = "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** 从一段工具/正文文本里抽出最后一个合法回环地址。后面的覆盖前面的。 */
export function extractPreviewUrl(text: string | undefined | null): string | null {
  if (!text) return null;
  const found: string[] = [];
  for (const match of text.matchAll(URL_RE)) {
    const url = loopbackPreviewUrl(match[0]);
    if (url) found.push(url);
  }
  if (found.length === 0) return null;
  const page = [...found].reverse().find((url) => !API_PATH.test(new URL(url).pathname));
  return preferPageUrl(page ?? found[found.length - 1]);
}

export function previewLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}
