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
import type { PanelView } from "./bridge";

/** panel → host 消息白名单。加类型 = 先在这里列出来，再写消费逻辑。 */
const PANEL_MESSAGE_TYPES = new Set(["ready"]);

function isPanelMessage(data: unknown): data is { type: string; payload?: unknown } {
	if (!data || typeof data !== "object" || Array.isArray(data)) return false;
	const t = (data as Record<string, unknown>).type;
	return typeof t === "string" && PANEL_MESSAGE_TYPES.has(t);
}

/** 单个面板的 iframe 包装。key 用 abs：abs 变了（重新审批）iframe 强制重载。 */
function PanelFrame({ panel }: { panel: PanelView }) {
	const [ready, setReady] = useState(false);
	const onMessage = useCallback((e: MessageEvent) => {
		if (e.source !== iframeRef.current?.contentWindow) return;
		if (isPanelMessage(e.data) && e.data.type === "ready") setReady(true);
	}, []);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	useEffect(() => {
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onMessage]);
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
