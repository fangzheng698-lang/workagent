/**
 * 浏览器安全策略 —— URL 白名单、权限白名单、UA 身份、下载限制。
 *
 * ## 规格（ADR-0011 §6）
 *
 * 这是内嵌浏览器的安全底线，全部是白名单制（默认拒绝）：
 *
 *   · 主框架导航只许 http/https + about:blank。file:/chrome-devtools:/
 *     javascript: 永不通过 —— will-navigate、will-redirect、
 *     setWindowOpenHandler 三处都调 isAllowedMainUrl，一处都不能漏；
 *   · 权限只开 clipboard-sanitized-write（页面"复制链接"按钮需要）。
 *     剪贴板**读取**永拒：页面永远不该看到用户在别处复制的内容。
 *     摄像头/麦克风/定位/通知全拒；
 *   · UA 剥掉 Electron/Cortex 标记（保留 Chromium 版本与平台），
 *     accounts.google.com 例外——Google 拒绝无 Electron 标记的
 *     账号识别步骤（OpenBot 实测沉淀的结论）；
 *   · 下载：并发与单文件大小双上限；文件名清洗防路径穿越。
 */

import { createHash } from "node:crypto";
import * as path from "node:path";

/** 主框架与弹窗允许的导航目标。 */
export function isAllowedMainUrl(value: string): boolean {
  if (value === "about:blank") return true;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** agent 工具入口的 URL 归一化：补协议、强制 http/https、限长。 */
export function normalizeBrowserUrl(input: string): string {
  const value = String(input ?? "").trim();
  if (!value) throw new Error("browserUrlRequired");
  if (value.length > 2048) throw new Error("browserUrlTooLong");
  const withProtocol = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  const url = new URL(withProtocol);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("browserUrlProtocol");
  return url.toString();
}

/**
 * 权限白名单。语义见文件头：写剪贴板放行（Chromium 仅在用户手势后询问），
 * 其余全拒。
 */
export function isAllowedBrowserPermission(permission: string): boolean {
  return permission === "clipboard-sanitized-write";
}

/**
 * 会话 UA：剥掉 Electron/Cortex 自标识。保留已安装 Chromium 的版本与
 * 宿主平台 —— 网站看到的就是一个普通的桌面 Chromium。
 */
export function sessionBrowserUserAgent(userAgent: string): string {
  return userAgent.replace(/\s(?:Electron|Cortex)\/[^\s]+/gu, "");
}

const GOOGLE_ACCOUNT_HOST = "accounts.google.com";

/**
 * 请求 UA。Google 账号域例外：保留 Electron 标记（Google 的账号识别
 * 步骤在没有它时直接拒绝）。其余站点用会话身份。
 */
export function browserRequestUserAgent(url: string, userAgent: string, electronVersion: string): string {
  const clean = sessionBrowserUserAgent(userAgent);
  const hostname = URL.parse(url)?.hostname.replace(/\.+$/u, "") ?? "";
  if (hostname !== GOOGLE_ACCOUNT_HOST) return clean;
  return clean.replace(/(Chrome\/[^\s]+)/u, `$1 Electron/${electronVersion}`);
}

/** 低熵 client hints（Electron 有 navigator.userAgentData 但不发请求头）。 */
export function browserClientHints(chromeVersion: string, platform: NodeJS.Platform): Record<string, string> {
  const platformName = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux";
  return {
    "Sec-CH-UA": `"Chromium";v="${chromeVersion.split(".")[0]}"`,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": `"${platformName}"`,
  };
}

/* ─────────── 下载限制 ─────────── */

export const DOWNLOAD_LIMITS = {
  maxActive: 3,
  maxBytes: 200 * 1024 * 1024,
} as const;

/** 文件名清洗：只留安全字符，防路径穿越与保留名。 */
export function sanitizeDownloadName(name: string, fallbackPrefix = "download"): string {
  // 先把路径分隔符替换掉再 basename：恶意名 "../../etc/passwd" 变成 ".._.._etc_passwd"
  // 而不是被 basename 剥成无害的 "passwd"——保留"这是个坏名字"的证据。
  const flat = String(name ?? "").replace(/[/\\]/g, "_");
  const base = path.basename(flat).replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "").trim();
  return base || `${fallbackPrefix}-${Date.now()}`;
}

/* ─────────── 持久化 URL 规则 ─────────── */

/**
 * 保存进 state 文件的 URL：剥 OAuth 回调凭据。重启后不能也不该
 * 恢复一次性的授权交换（code/state/access_token 等）。
 */
const OAUTH_CREDENTIAL_PARAMS = [
  "code",
  "state",
  "access_token",
  "id_token",
  "refresh_token",
  "oauth_token",
  "oauth_verifier",
];

export function persistentBrowserUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "about:blank";
    url.username = "";
    url.password = "";
    const fragment = new URLSearchParams(url.hash.slice(1));
    let changed = false;
    for (const key of OAUTH_CREDENTIAL_PARAMS) {
      url.searchParams.delete(key);
      if (fragment.has(key)) {
        fragment.delete(key);
        changed = true;
      }
    }
    if (changed) url.hash = fragment.toString();
    return url.toString();
  } catch {
    return "about:blank";
  }
}

/* ─────────── 分区命名 ─────────── */

/** 共享分区：所有未声明独立会话的 agent 共用（登录态互认）。 */
export const SHARED_BROWSER_PARTITION = "persist:cortex-browser";

/** 每 agent 独立分区的分区名（agentId 的 SHA-256 前 32 位，与 OpenBot 同规）。 */
export function agentBrowserPartition(agentId: string): string {
  return `persist:cortex-browser-agent-${agentHashKey(agentId)}`;
}

export function agentHashKey(agentId: string): string {
  return cryptoHash(String(agentId ?? "")).slice(0, 32);
}

function cryptoHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
