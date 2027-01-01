/**
 * 插件面板容器 —— 右侧栏的「插件面板」页。
 *
 * ## 隔离模型（与 AGH 的关键分歧）
 *
 * AGH 把插件 UI 作为原生 JS 注入 workbench 文档（非沙箱），信任靠逐版本
 * 审批兜底。Cortex 的边界是「渲染层不可信」，所以这里一律：
 *
 *   · sandbox iframe：allow-scripts + 无 allow-same-origin —— 插件页面
 *     拿不到宿主 DOM、localStorage、cookie，跨域即被浏览器拦截
 *   · postMessage 白名单桥：panel → host 目前只认 `{ type: "ready" }`，
 *     host → panel 只发 init。后续加数据通道，一个类型一条白名单，
 *     绝不做"任意转发"
 *
 * ## 只渲染 approved
 *
 * abs 只在 approved 状态由主进程下发（未审批的连加载地址都拿不到，
 * 见 main.ts panels:list）。stale / unapproved 显示状态说明与审批入口。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { PanelDataResponse, PanelView } from "./bridge";

/**
 * panel → host 消息白名单。加类型 = 先在这里列出来，再写消费逻辑。
 * T1 加了 request：数据请求，kind 裁决在主进程（panel-data.ts 白名单），
 * 渲染层只验信封形态（isPanelMessage 只认 type，不解析 kind）。
 */
const PANEL_MESSAGE_TYPES = new Set(["ready", "request"]);

function isPanelMessage(data: unknown): data is { type: string; payload?: unknown } {
	if (!data || typeof data !== "object" || Array.isArray(data)) return false;
	const t = (data as Record<string, unknown>).type;
	return typeof t === "string" && PANEL_MESSAGE_TYPES.has(t);
}

/**
 * host → panel 推送事件白名单（T2：推信号、拉数据）。
 * 事件零载荷——面板收到 name 后自行走 request 通道拉数据。
 * 主进程只广播名单内的事件名（main.ts 治理观察口），渲染层再过滤一次
 * （双保险：任何一侧漏了名单更新，面板也拿不到名单外的事件）。
 */
const PANEL_EVENT_NAMES = new Set(["trace-updated"]);

/** 面板侧消息形态：ready / request。host→panel 的 event 只发给已 ready 的 frame。 */
function isPanelEventName(name: unknown): name is string {
	return typeof name === "string" && PANEL_EVENT_NAMES.has(name);
}

/** 单个面板的 iframe 包装。key 用 abs：abs 变了（重新审批）iframe 强制重载。 */
function PanelFrame({ panel }: { panel: PanelView }) {
	const [ready, setReady] = useState(false);
	const onMessage = useCallback((e: MessageEvent) => {
		if (e.source !== iframeRef.current?.contentWindow) return;
		if (!isPanelMessage(e.data)) return;
		if (e.data.type === "ready") {
			setReady(true);
			return;
		}
		// T1 数据通道：只验信封（type=request），kind/参数裁决全在主进程。
		// 面板侧并发请求靠 requestId 回填；超时 8s 由这里兜底，面板不会等死。
		const body = e.data as { type: string; requestId?: unknown; payload?: unknown };
		if (typeof body.requestId !== "string" || body.requestId.length === 0 || body.requestId.length > 64) return;
		if (typeof body.payload !== "object" || body.payload === null || Array.isArray(body.payload)) return;
		const kind = (body.payload as Record<string, unknown>).kind;
		if (typeof kind !== "string") return;
		const api = window.cerebro?.panelData;
		if (!api) return;
		const win = iframeRef.current?.contentWindow;
		let settled = false;
		// 超时兜底（面板永远等不到响应时至少拿到一条明确错误）
		const timer = window.setTimeout(() => {
			if (settled || !win) return;
			settled = true;
			win.postMessage({ type: "response", requestId: body.requestId, ok: false, error: "数据请求超时（8s）" }, "*");
		}, 8_000);
		void api({ pluginId: panel.pluginId, panelId: panel.panelId, requestId: body.requestId, kind })
			.then((resp: PanelDataResponse) => {
				if (settled || !win) return;
				settled = true;
				window.clearTimeout(timer);
				// 只回给发请求的那个 frame（e.source 已验过 === 本 iframe）
				win.postMessage({ type: "response", ...resp }, "*");
			})
			.catch((err: unknown) => {
				if (settled || !win) return;
				settled = true;
				window.clearTimeout(timer);
				win.postMessage({ type: "response", requestId: body.requestId, ok: false, error: err instanceof Error ? err.message : "数据通道失败" }, "*");
			});
	}, [panel.pluginId, panel.panelId]);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	useEffect(() => {
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onMessage]);
	// T2：订阅主进程推送事件（零载荷信号），白名单过滤后转给本面板。
	// 活跃面板自持订阅：切走时组件卸载、退订函数自动跑。
	useEffect(() => {
		const api = window.cerebro?.onPanelEvent;
		if (!api) return;
		return api((e) => {
			if (!isPanelEventName(e?.name)) return;
			const win = iframeRef.current?.contentWindow;
			if (!win) return;
			win.postMessage({ type: "event", name: e.name }, "*");
		});
	}, []);
	return (
		<div className="plugin-panel-frame" style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
			{!ready && <div className="plugin-panel-loading">面板加载中…</div>}
			<iframe
				ref={iframeRef}
				src={`file://${panel.abs}`}
				title={`${panel.pluginName} · ${panel.title}`}
				/**
				 * sandbox 白名单刻意只有 allow-scripts：不给 allow-same-origin
				 * （否则 file:// 同源等于放弃隔离），不给 allow-forms/popups。
				 */
				sandbox="allow-scripts"
				style={{ flex: 1, border: "none", width: "100%", display: ready ? "block" : "none" }}
				onLoad={() => {
					iframeRef.current?.contentWindow?.postMessage(
						{ type: "init", payload: { pluginId: panel.pluginId, panelId: panel.panelId } },
						"*",
					);
				}}
			/>
		</div>
	);
}

export function PluginPanels() {
	const [panels, setPanels] = useState<PanelView[] | null>(null);
	const [activeKey, setActiveKey] = useState<string>("");

	const refresh = useCallback(async () => {
		const api = window.cerebro?.panelsList;
		if (!api) return;
		const list = await api();
		setPanels(list);
		setActiveKey((cur) => {
			if (cur && list.some((p) => `${p.pluginId}/${p.panelId}` === cur && p.state === "approved")) return cur;
			const first = list.find((p) => p.state === "approved");
			return first ? `${first.pluginId}/${first.panelId}` : "";
		});
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	if (panels === null) return <div className="panel-empty">读取面板列表…</div>;

	const approved = panels.filter((p) => p.state === "approved");
	const pending = panels.filter((p) => p.state !== "approved");

	if (!approved.length) {
		return (
			<div className="panel-empty">
				<p>还没有已启用的插件面板。</p>
				{pending.length > 0 && (
					<p style={{ fontSize: 12, opacity: 0.7 }}>
						{pending.length} 个面板待审批 —— 到 设置 → 插件 里查看并启用。
					</p>
				)}
			</div>
		);
	}

	const active = approved.find((p) => `${p.pluginId}/${p.panelId}` === activeKey) ?? approved[0];

	return (
		<div className="plugin-panels" style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
			{approved.length > 1 && (
				<div className="plugin-panel-tabs" role="tablist">
					{approved.map((p) => {
						const key = `${p.pluginId}/${p.panelId}`;
						return (
							<button
								key={key}
								role="tab"
								aria-selected={key === `${active.pluginId}/${active.panelId}`}
								data-active={key === `${active.pluginId}/${active.panelId}` || undefined}
								className="plugin-panel-tab"
								title={`${p.pluginName} · ${p.title}`}
								onClick={() => setActiveKey(key)}
							>
								{p.title}
							</button>
						);
					})}
				</div>
			)}
			<PanelFrame key={`${active.pluginId}/${active.panelId}/${active.abs}`} panel={active} />
		</div>
	);
}
