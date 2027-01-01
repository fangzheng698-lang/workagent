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

/** T1 的数据类型白名单。加类型先在这里列名，main.ts handler 表同列。 */
export const PANEL_DATA_KINDS = ["trajectory"] as const;

export const PANEL_REQUEST_TIMEOUT_MS = 8_000;
/** requestId 防滥用上限：面板不需要长 ID。 */
export const PANEL_REQUEST_ID_MAX = 64;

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
