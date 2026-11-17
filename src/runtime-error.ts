/**
 * 对话内运行时错误提示的唯一措辞来源。
 *
 * 背景（2026-11-15）：网关 402「成员余额不足」时 SDK 不抛异常、也不带
 * errorMessage，一轮空回复被当成正常结束 —— 聊天界面只剩用户那句，
 * 看起来像「发出去没反应」。设置页的「测试连通」能报 402，但用户当时
 * 在对话里，收不到那条提示。
 *
 * 这里只做纯字符串分类，渲染层拿去画 error / notice 块。不碰 IPC、
 * 不碰 SDK，可以单独打包跑门禁。
 */

const SETTINGS_TIP = "去「设置 → 模型与凭据 → 测试连通」确认；额度不足要充值或更换 API Key。";
const NETWORK_TIP = "检查本机网络或代理后重试。这不是账户额度问题。";

/** 零事件多久算「没响应」。正常工具轮会先来 tool-start，30 秒足够宽松。 */
export const NO_RESPONSE_TIMEOUT_MS = 30_000;

/**
 * 重试条自己的收口。SDK 在 sleep 期间只发 start，end 要等倒计时走完，
 * 而且非 error 事件会被登记键闸门丢掉。过了宣告的等待再留一小段余量，
 * 仍没收到 end，就当这条重试已经结束，不能让黄条永久停在「Ns 后」。
 */
export const RETRY_LINGER_MS = 2_000;

/** 终态运行时错误在对话里留多久。留痕够看清原因，不永久占着主区。 */
export const RUNTIME_ERROR_DISMISS_MS = 12_000;

export function retryClearDelayMs(delayMs: number, now = Date.now(), startedAt = now): number {
  const wait = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  const elapsed = Math.max(0, now - startedAt);
  return Math.max(0, wait + RETRY_LINGER_MS - elapsed);
}

/** 看门狗提示用 notice 块：它是「可能有问题」，不是这轮已经判定失败。 */
export const NO_RESPONSE_MESSAGE =
  `超过 30 秒还没收到模型回复，可能是网关额度不足、Key 无效或网络异常。${SETTINGS_TIP}`;

export type RuntimeErrorKind =
  | "quota"
  | "auth"
  | "rate-limit"
  | "config"
  | "network"
  | "unavailable"
  | "no-reply"
  | "unknown";

const clip = (s: string, n = 140): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * 连接层失败。必须先于额度：空回复兜底会把「额度不足」写进猜测句，
 * 真实的 ENETUNREACH 若排在后面，标题就会被编成网关 402。
 */
const NETWORK_RE = /enetunreach|ehostunreach|enotfound|econnrefused|econnreset|eai_again|etimedout|socket hang up|fetch failed|connection error|getaddrinfo|network is unreachable|网络不可达|没有到主机的路由|无法连接/;

/** 从 SDK / IPC 的原始错误文本里认出用户能照着做的那一类。 */
export function classifyRuntimeError(raw: string | null | undefined): RuntimeErrorKind {
  const lower = String(raw ?? "").toLowerCase();
  if (!lower) return "no-reply";
  if (NETWORK_RE.test(lower)) return "network";
  if (/\b402\b|余额不足|额度不足|账户欠费|欠费|insufficient[_ -]?quota|quota exceeded|payment required/.test(lower)) return "quota";
  if (/\b401\b|\b403\b|invalid[_ -]?api[_ -]?key|unauthori[sz]ed|authentication|key 无效|密钥无效|权限不足/.test(lower)) return "auth";
  if (/\b429\b|rate[_ -]?limit|too many requests|限流/.test(lower)) return "rate-limit";
  if (/\b400\b|\b404\b|\b422\b|model.*not found|模型不存在|unknown model|协议不对|base ?url/.test(lower)) return "config";
  if (/\b5\d\d\b|timeout|timed out|超时|network|网络|宿主|未初始化|未启动|已退出/.test(lower)) return "unavailable";
  if (/没有回复|没有返回|没有任何回复|no response|empty response|空回复|模型没有返回内容/.test(lower)) return "no-reply";
  return "unknown";
}

/** 一条可直接画进 error 块的完整文案。原始信息截断，避免 SDK 堆栈撑爆气泡。 */
export function describeRuntimeError(raw: string | null | undefined): string {
  const text = String(raw ?? "").trim();
  const detail = text ? ` 原始信息：${clip(text)}` : "";
  switch (classifyRuntimeError(text)) {
    case "quota":
      return `模型账户额度不足（网关 402，本轮没有产生回复）。${SETTINGS_TIP}${detail}`;
    case "network":
      return `网络不可达，请求没有送到网关。${NETWORK_TIP}${detail}`;
    case "auth":
      return `API Key 无效或已过期，网关拒绝了请求。${SETTINGS_TIP}${detail}`;
    case "rate-limit":
      return `网关限流，本轮请求被拒。稍后重试，或换一个模型端点。${detail}`;
    case "config":
      return `网关地址、模型名或协议不匹配，请求被拒。去「设置 → 模型与凭据」核对。${detail}`;
    case "unavailable":
      return `网关不可用或运行时异常，本轮没能完成。${SETTINGS_TIP}${detail}`;
    case "no-reply":
      return `模型没有返回任何内容。${SETTINGS_TIP}${detail}`;
    default:
      return clip(text) || "运行时发生未知错误。";
  }
}
