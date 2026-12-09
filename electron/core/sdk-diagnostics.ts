/**
 * Pi SDK 建会话时收集的非致命诊断 → 界面旁注。
 *
 * 背景：从 Pi 1.6.0 起，`createAgentSession` 会返回 `extensionsResult`（带
 * errors/warnings）与 `modelFallbackMessage`。这些是"会话能起来，但某处不对"
 * 的信号：扩展没装上、MCP 没连上、恢复模型被回退。SDK 把它们交给 host 展示，
 * 但 Cortex 之前只解构了 `session`，诊断全丢在 console.warn 里——用户在界面上
 * 完全看不到，只会觉得"工具怎么少了 / 模型怎么变了"。
 *
 * 这里把诊断压成一句中文旁注，走既有的 notice 事件（不是 error，不打断对话）。
 *
 * ## 不变量
 * - 没诊断 → 空数组，不发空旁注。
 * - 一条诊断一句话，路径+原因截断到可读长度；SDK 堆栈不往界面塞。
 * - error / warning / 模型回退各归一类，措辞可区分。
 * - 纯函数，不碰 IPC / SDK / emit，可单独打包跑门禁。
 */

export interface SdkSessionDiagnostics {
  errors?: Array<{ path: string; error: string }>;
  warnings?: Array<{ path: string; warning: string }>;
  modelFallbackMessage?: string;
}

/**
 * 只取原因的第一句。SDK 的错误常带 "\nRequire stack:\n- /abs/path..." 尾巴，
 * 整段塞进旁注会把本机绝对路径和堆栈漏给用户，也撑爆气泡。
 */
const clip = (s: string, n = 160): string => {
  let one = String(s ?? "")
    .split(/\n|Require stack:/i)[0]
    .replace(/\s+/g, " ")
    .trim();
  // 没有换行但仍是 "… - /abs/path" 形式的 require stack，再切一次。
  one = one.replace(/\s+-\s+\/.*$/, "").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

const shortPath = (p: string): string => {
  const one = String(p ?? "").replace(/\\/g, "/");
  const parts = one.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : one;
};

/**
 * "没有可用模型"的回退消息由 Cortex 自己的凭据自检发更明确的 error 块
 * （见 pi-runtime 的 modelInfo 探测），这里再发一条只会重复打扰。
 */
const CREDENTIAL_FALLBACK_RE = /no models? available|use \/login|log into a provider|no provider|api key/i;

/** 把 SDK 诊断转成旁注文案。顺序固定：错误 → 警告 → 模型回退。 */
export function sdkStartupNotices(d: SdkSessionDiagnostics | undefined | null): string[] {
  const out: string[] = [];
  if (!d) return out;

  for (const e of d.errors ?? []) {
    out.push(`扩展加载失败（${shortPath(e.path)}）：${clip(e.error)}`);
  }
  for (const w of d.warnings ?? []) {
    out.push(`扩展警告（${shortPath(w.path)}）：${clip(w.warning)}`);
  }
  if (d.modelFallbackMessage && !CREDENTIAL_FALLBACK_RE.test(d.modelFallbackMessage)) {
    out.push(`会话模型已回退：${clip(d.modelFallbackMessage)}`);
  }
  return out;
}
