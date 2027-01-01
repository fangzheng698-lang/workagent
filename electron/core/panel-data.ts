/**
 * 插件面板 ↔ 主进程数据通道 —— 请求信封的纯判定。
 *
 * ## 为什么裁决在主进程，渲染层只做信封
 *
 * 「渲染层不可信」边界：iframe 里的 panel 想要什么数据，渲染层（转发者）
 * 说了不算——kind 白名单、参数校验、数据源选择全在主进程 handler 表里，
 * 渲染层只验信封形态（type/requestId/payload 存在）然后透传。这样即使
 * 渲染层被注入代码篡改，也拿不到白名单外的任何数据。
 *
 * ## 消息形态（T1）
 *
 * panel → host：  { type: "request", requestId, payload: { kind, args? } }
 * host → panel：  { type: "response", requestId, ok: true, data }
 *            或   { type: "response", requestId, ok: false, error }
 *
 * 加数据类型 = 在 PANEL_DATA_KINDS 里注册 handler（main.ts），再在本文件
 * 的 PANEL_DATA_KINDS 列出名字并写校验——两处缺一，门禁会拦。
 *
 * ## requestId 纪律
 *
 * 面板可能并发发多个请求，响应靠 requestId 回填匹配。渲染层超时 8s
 * fail（PANEL_REQUEST_TIMEOUT_MS），不给面板"永远等下去"的机会。
 */

export type PanelDataRequest = {
	requestId: string;
	kind: string;
	args?: Record<string, unknown>;
};

export type PanelDataResponse =
	| { requestId: string; ok: true; data: unknown }
	| { requestId: string; ok: false; error: string };

/** T1/T2 的数据类型白名单。加类型先在这里列名，main.ts handler 表同列。 */
export const PANEL_DATA_KINDS = ["trajectory", "export-training"] as const;

export const PANEL_REQUEST_TIMEOUT_MS = 8_000;
/** requestId 防滥用上限：面板不需要长 ID。 */
export const PANEL_REQUEST_ID_MAX = 64;

/* ── export-training：导出边界（训练数据底座的安全要求） ── */

export const TRAINING_EXPORT_FORMAT = "sft-dpo-v1";
/** 面板整理好的样本文本上限：2MB。面板不是传文件的通道。 */
export const TRAINING_EXPORT_MAX_CHARS = 2_000_000;

/**
 * 脱敏在导出边界：写盘前的最后一道。训练数据会离开本机，
 * 凭据类内容一律行内替换。模式宁误勿漏——替换掉的是明文凭据，
 * 误伤代码里同名变量无实际损害。
 */
const REDACT_PATTERNS: Array<[RegExp, string]> = [
	[/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED:api-key]"],
	[/AKIA[0-9A-Z]{12,}/g, "[REDACTED:aws-key]"],
	[/ghp_[A-Za-z0-9]{20,}/g, "[REDACTED:github-token]"],
	[/(?:password|passwd|token|secret|api[-_]?key|authorization)["']?\s*[:=]\s*["']?[^\s"',;}\n]{4,}/gi, "[REDACTED:credential]"],
];

export function redactForExport(text: string): { content: string; redacted: number } {
	let redacted = 0;
	let content = text;
	for (const [re, replacement] of REDACT_PATTERNS) {
		content = content.replace(re, () => {
			redacted++;
			return replacement;
		});
	}
	return { content, redacted };
}

/** 校验导出请求参数。返回 null 表示拒收（错误信息进 response）。 */
export function parseTrainingExportArgs(args: Record<string, unknown> | undefined): { format: string; content: string } | { error: string } {
	if (!args) return { error: "导出请求缺参数" };
	if (args.format !== TRAINING_EXPORT_FORMAT) return { error: `format 只支持 ${TRAINING_EXPORT_FORMAT}` };
	if (typeof args.content !== "string" || args.content.length === 0) return { error: "导出内容为空" };
	if (args.content.length > TRAINING_EXPORT_MAX_CHARS) return { error: "导出内容超过 2MB 上限——面板不是传文件的通道" };
	return { format: args.format, content: args.content };
}

/** 校验面板发来的请求信封。不合法的返回 null（静默丢弃，不回错误——防探测）。 */
export function parsePanelDataRequest(data: unknown): PanelDataRequest | null {
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const obj = data as Record<string, unknown>;
	if (obj.type !== "request") return null;
	if (typeof obj.requestId !== "string" || obj.requestId.length === 0 || obj.requestId.length > PANEL_REQUEST_ID_MAX) return null;
	if (typeof obj.payload !== "object" || obj.payload === null || Array.isArray(obj.payload)) return null;
	const payload = obj.payload as Record<string, unknown>;
	if (typeof payload.kind !== "string" || !PANEL_DATA_KINDS.includes(payload.kind as (typeof PANEL_DATA_KINDS)[number])) return null;
	// T1 的 trajectory 不带参数；未来带参数的类型必须在这里逐键校验
	if (payload.args !== undefined && (typeof payload.args !== "object" || payload.args === null || Array.isArray(payload.args))) return null;
	return {
		requestId: obj.requestId,
		kind: payload.kind,
		...(payload.args !== undefined ? { args: payload.args as Record<string, unknown> } : {}),
	};
}

/** 主进程统一响应信封。失败也回 requestId——面板要能对上哪条失败了。 */
export function panelDataOk(requestId: string, data: unknown): PanelDataResponse {
	return { requestId, ok: true, data };
}

export function panelDataError(requestId: string, error: string): PanelDataResponse {
	return { requestId, ok: false, error: error.slice(0, 200) };
}
