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
export const PANEL_DATA_KINDS = ["trajectory", "export-training", "training-samples", "train-submit", "train-status"] as const;

export const PANEL_REQUEST_TIMEOUT_MS = 8_000;
/** requestId 防滥用上限：面板不需要长 ID。 */
export const PANEL_REQUEST_ID_MAX = 64;

/* ── 训练样本组装（① 样本结构升级） ── */

export const TRAINING_SAMPLE_FORMAT = "sft-dpo-v2";

/** 组装输入的事件形态（TrajectoryEvent 的结构化子集，避免跨模块类型耦合）。 */
export interface SampleEvent {
	type: string;
	at: string;
	tool?: string;
	summary?: string;
	detail?: string;
	status?: string;
}

export interface TrainingSample {
	kind: "sft" | "dpo";
	instruction: string;
	/** SFT：模型/工具实际做了什么（成功执行的原文摘要）。 */
	output?: string;
	/** DPO：被拦/失败的动作（负样本侧）。 */
	rejected?: string;
	at: string;
}

/**
 * 从轨迹事件组装结构化训练样本。
 *
 * 分组规则：一条 user_message 开启一组（到下一条为止）。组内：
 *   · 成功的 tool 事件 → SFT 样本（instruction=用户输入原文，output=执行摘要串）
 *   · blocked / fail 的 tool 事件 → DPO 负样本（rejected=被拦动作）
 * 没有用户输入开头的尾部组跳过——没有 instruction 的样本不是监督样本。
 *
 * 纯函数：面板数据域的组装逻辑必须可被门禁直接 import 测试。
 */
export function buildTrainingSamples(events: SampleEvent[]): TrainingSample[] {
	const samples: TrainingSample[] = [];
	let instruction = "";
	let instructionAt = "";
	let outputs: string[] = [];
	const flush = () => {
		if (!instruction) return;
		if (outputs.length > 0) {
			samples.push({ kind: "sft", instruction, output: outputs.join("\n"), at: instructionAt });
		}
		outputs = [];
	};
	for (const ev of events) {
		if (ev.type === "user_message") {
			flush();
			instruction = (ev.detail ?? ev.summary ?? "").trim();
			instructionAt = ev.at;
			continue;
		}
		if (ev.type !== "tool" && ev.type !== "blocked") continue;
		if (!instruction) continue; // 没有用户输入开头的动作不进样本
		const action = [ev.tool, ev.detail ?? ev.summary ?? ""].filter(Boolean).join(" ");
		if (ev.type === "blocked" || ev.status === "fail" || ev.status === "blocked") {
			// DPO 负样本。不打断本组：后续成功动作仍归同一 instruction（flush 在组尾统一做）
			samples.push({ kind: "dpo", instruction, rejected: action, at: ev.at });
		} else if (ev.status === "ok") {
			outputs.push(action);
		}
	}
	flush();
	return samples;
}

/** 样本数组 → JSONL 文本（导出 content 的唯一来源）。 */
export function samplesToJsonl(samples: TrainingSample[]): string {
	return samples
		.map((s) => JSON.stringify({ format: TRAINING_SAMPLE_FORMAT, ...s }))
		.join("\n");
}

/* ── 云端训练 API（② 第三层：主进程代理，密钥不回面板） ── */

/** 训练服务配置（settings.trainingService；参照 gateway 先例，密钥存主进程）。 */
export interface TrainingServiceConfig {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
}

/**
 * 校验 baseUrl：训练数据会离开本机，所以外网必须 https；
 * localhost / 127.0.0.1 放行 http（自建服务在本机跑，数据不出机器）。
 */
export function normalizeTrainingBaseUrl(raw: string | undefined): string | null {
	if (!raw || typeof raw !== "string") return null;
	const url = raw.trim().replace(/\/+$/, "");
	if (/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(url)) return url;
	if (/^http:\/\/(localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(url)) return url;
	return null;
}

/** train-submit 参数校验。content 不得超过导出上限；model 缺省走配置。 */
export function parseTrainSubmitArgs(args: Record<string, unknown> | undefined): { content: string; model?: string } | { error: string } {
	if (!args) return { error: "提交请求缺参数" };
	if (typeof args.content !== "string" || args.content.length === 0) return { error: "训练数据为空" };
	if (args.content.length > TRAINING_EXPORT_MAX_CHARS) return { error: "训练数据超过 2MB 上限" };
	if (args.model !== undefined && (typeof args.model !== "string" || !/^[\w.-]{1,80}$/.test(args.model))) return { error: "model 名不合法" };
	return { content: args.content, ...(typeof args.model === "string" ? { model: args.model } : {}) };
}

/** train-status 参数校验：job id 形态限制（防 SSRF 拼路径）。 */
export function parseTrainStatusArgs(args: Record<string, unknown> | undefined): { jobId: string } | { error: string } {
	const jobId = args?.jobId;
	if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(jobId)) return { error: "job id 不合法" };
	return { jobId };
}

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
