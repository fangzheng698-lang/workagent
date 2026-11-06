/**
 * 网关连通性探测。
 *
 * ## 为什么必须真发一次 chat/completions
 *
 * 「有没有额度」只有发起一次真实调用才知道。GET /models 或读配置都查不出
 * 402 成员余额不足 —— 用户看到的现象是「配置写好了、界面也说保存成功，
 * 但发消息没反应」。WorkBuddy 自定义模型行右侧的链条图标做的就是这件事，
 * 这里对齐它：用表单里当前填的值打一发最小请求，把 HTTP 状态、耗时和
 * 网关原文里的失败原因直接回给界面。
 *
 * ## 边界
 *
 * 纯函数：不读设置文件、不写 process.env、不碰模型目录、不落盘。
 * 调用方（主进程 IPC）只做字段校验。这样「测试」永远不会污染正在跑的会话，
 * 也不会出现「测过了但运行时其实没换」的假绿。
 */

import type { GatewayConfig } from "./gateway.js";

export interface GatewayProbeResult {
  ok: boolean;
  /** 网络层失败时为 null。 */
  status: number | null;
  latencyMs: number;
  endpoint: string;
  model: string;
  /** 面向用户的结论，可直接显示。 */
  message: string;
  /** 网关返回的原始错误片段（截断、单行化）。 */
  detail?: string;
}

const MAX_DETAIL = 240;

function short(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL)}…` : flat;
}

/** 从网关错误体里抽出人能读懂的那句话；不是 JSON 就回原文。 */
function bodyMessage(raw: string): string {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const err = o.error;
    if (typeof err === "string" && err.trim()) return short(err.trim());
    if (err && typeof err === "object") {
      const m = (err as Record<string, unknown>).message ?? (err as Record<string, unknown>).msg;
      if (typeof m === "string" && m.trim()) return short(m.trim());
    }
    for (const k of ["message", "msg", "detail", "error_description"]) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return short(v.trim());
    }
  } catch {
    /* 非 JSON 网关就直接用原文 */
  }
  return short(raw);
}

function isPayloadError(raw: string): boolean {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    /* 有些网关用 HTTP 200 包一层错误对象，不能只看状态码 */
    return !!o.error && !o.choices && !o.content;
  } catch {
    return false;
  }
}

export async function probeGateway(
  cfg: GatewayConfig,
  timeoutMs = 12_000,
): Promise<GatewayProbeResult> {
  const base = (cfg.baseUrl ?? "").trim().replace(/\/+$/, "");
  const key = (cfg.apiKey ?? "").trim();
  const model = (cfg.model ?? "").trim();
  const anthropic = cfg.api === "anthropic-messages";
  const endpoint = anthropic ? `${base}/v1/messages` : `${base}/chat/completions`;
  const started = Date.now();

  const make = (
    r: Omit<GatewayProbeResult, "endpoint" | "model" | "latencyMs">,
  ): GatewayProbeResult => ({
    ...r,
    endpoint,
    model,
    latencyMs: Date.now() - started,
  });

  if (!base || !key || !model) {
    return make({ ok: false, status: null, message: "请填全 Base URL、API Key 和模型 ID" });
  }
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return make({ ok: false, status: null, message: "Base URL 不是合法地址" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return make({ ok: false, status: null, message: "Base URL 只支持 http / https" });
  }

  /**
   * max_tokens 给 16：给 1 会被部分网关以「低于最小值」拒掉，
   * 那样测出来的是参数错误而不是连通性。
   */
  const body = anthropic
    ? { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] }
    : { model, max_tokens: 16, stream: false, messages: [{ role: "user", content: "ping" }] };
  const headers: Record<string, string> = anthropic
    ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { "content-type": "application/json", authorization: `Bearer ${key}` };

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = (e as Error)?.name ?? "";
    const msg = (e as Error)?.message ?? String(e);
    const timeout = name === "TimeoutError" || name === "AbortError";
    return make({
      ok: false,
      status: null,
      message: timeout
        ? `连接超时（>${timeoutMs}ms）：网关没响应，检查地址和网络`
        : `连不上网关：${short(msg)}`,
    });
  }

  let raw = "";
  try {
    raw = await res.text();
  } catch {
    /* 空响应体也照样按状态码判 */
  }
  const detail = raw ? bodyMessage(raw) : "";
  const withDetail = (s: string) => (detail ? `${s}：${detail}` : s);

  if (res.ok) {
    if (isPayloadError(raw)) {
      return make({
        ok: false,
        status: res.status,
        message: withDetail("网关返回 200，但内容其实是错误"),
        detail: short(raw),
      });
    }
    return make({
      ok: true,
      status: res.status,
      message: `连通正常 · ${Date.now() - started}ms · 模型 ${model} 可调用，额度可用`,
    });
  }

  const byStatus: Record<number, string> = {
    400: "请求被拒（400）：检查模型名与协议是否匹配",
    401: "API Key 无效或已失效（401）",
    402: "余额 / 额度不足（402）",
    403: "无权限访问该模型或端点（403）",
    404: "地址或模型不存在（404）：检查 Base URL 与模型 ID",
    408: "网关处理超时（408）",
    422: "请求参数不合法（422）",
    429: "请求被限流（429）",
  };
  const label = byStatus[res.status]
    ?? (res.status >= 500 ? `网关服务端错误（${res.status}）` : `网关返回 HTTP ${res.status}`);
  return make({
    ok: false,
    status: res.status,
    message: withDetail(label),
    detail: short(raw),
  });
}
