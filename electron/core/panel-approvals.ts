/**
 * 插件面板的「逐版本审批」存储与状态判定。
 *
 * ## 信任模型（对齐 AGH，按 Cortex 哲学收紧）
 *
 * AGH 的教训值得全抄：**装 ≠ 批**。插件装载成功、面板解析出来，都不代表
 * 用户同意了这个界面。审批的判据是 entry 文件内容的 sha256：
 *
 *   · 未审批（unapproved）—— 面板不出现在 UI，连入口 URL 都不给
 *   · 已审批（approved）—— 记录里的 hash 与当前文件一致，可以注入
 *   · 失效（stale）—— 有过审批，但文件变了（插件更新/手改）。自动回落
 *     到不可用，需要用户重新审批。**更新不继承审批权**，和 AGH 一致。
 *
 * 随时可以撤销；撤销后回到 unapproved。
 *
 * ## 与 AGH 的关键分歧：注入方式不抄它
 *
 * AGH 把插件 UI 作为原生 JS 跑进 workbench 文档（非沙箱），靠"审了才放"
 * 兜底。Cortex 的边界是「渲染层不可信」，所以面板一律走 sandbox iframe
 * （allow-scripts、无 allow-same-origin）+ postMessage 白名单桥。审批
 * 只决定"加不加载载"，不放宽隔离。
 *
 * ## 存储语义：fail-closed
 *
 * 审批文件读不了 → 全部按 unapproved（宁可让你重新点一次，也不让没批
 * 的界面混进来）。这是治理数据，不是缓存，方向与 outcome-store 的
 * fail-open 相反 —— 这里 fail-open 等于审批旁路。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** 单条审批：hash 是批下去那一刻 entry 内容的指纹。 */
export interface PanelApproval {
	pluginId: string;
	panelId: string;
	hash: string;
	/** ISO 时间戳，展示用，不参与判定。 */
	approvedAt: string;
}

/** 键为 `${pluginId}/${panelId}` 的审批表。 */
export type PanelApprovalMap = Record<string, PanelApproval>;

export const PANEL_APPROVALS_FILENAME = "panel-approvals.json";

export function panelApprovalsPath(userDataDir: string | undefined): string | null {
	if (!userDataDir) return null;
	return path.join(userDataDir, PANEL_APPROVALS_FILENAME);
}

/** 读审批表。任何读/解析失败都返回空表 —— fail-closed，不做半页恢复。 */
export function loadPanelApprovals(userDataDir: string | undefined): PanelApprovalMap {
	const file = panelApprovalsPath(userDataDir);
	if (!file || !fs.existsSync(file)) return {};
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: PanelApprovalMap = {};
		for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
			const v = (value ?? {}) as Record<string, unknown>;
			if (typeof v.pluginId !== "string" || typeof v.panelId !== "string" || typeof v.hash !== "string") continue;
			if (!key.includes("/") || key !== `${v.pluginId}/${v.panelId}`) continue;
			out[key] = {
				pluginId: v.pluginId,
				panelId: v.panelId,
				hash: v.hash,
				approvedAt: typeof v.approvedAt === "string" ? v.approvedAt : "",
			};
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * 写入一条审批。写穿：同步落盘，写失败**必须抛出** —— 调用方（IPC）把
 * 失败如实报给 UI，绝不出现「界面显示已批、磁盘上没有」的假状态。
 */
export function approvePanel(userDataDir: string | undefined, approval: Omit<PanelApproval, "approvedAt">): PanelApproval {
	const file = panelApprovalsPath(userDataDir);
	if (!file) throw new Error("userData 未就绪，无法写入面板审批");
	const map = loadPanelApprovals(userDataDir);
	const full: PanelApproval = { ...approval, approvedAt: new Date().toISOString() };
	map[`${approval.pluginId}/${approval.panelId}`] = full;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(map, null, "\t")}\n`);
	return full;
}

/** 撤销一条审批。本来就没批也算成功（幂等）。 */
export function revokePanel(userDataDir: string | undefined, pluginId: string, panelId: string): { ok: boolean; existed: boolean } {
	const file = panelApprovalsPath(userDataDir);
	if (!file || !fs.existsSync(file)) return { ok: true, existed: false };
	const map = loadPanelApprovals(userDataDir);
	const key = `${pluginId}/${panelId}`;
	if (!(key in map)) return { ok: true, existed: false };
	delete map[key];
	try {
		fs.writeFileSync(file, `${JSON.stringify(map, null, "\t")}\n`);
		return { ok: true, existed: true };
	} catch {
		// 写失败时内存已删但磁盘还在 —— 下次 load 仍是 approved？不会：
		// load 每次读盘，磁盘未变则仍 approved。必须如实报失败，让 UI 提示重试。
		return { ok: false, existed: true };
	}
}

/** 插件面板当前对用户的审批状态。 */
export type PanelState = "unapproved" | "approved" | "stale";

/**
 * 状态判定。stale = 有审批记录但 hash 与当前文件不一致 —— 这正是
 * 「更新不继承审批权」的落点：插件更新改了 entry，旧审批自动作废。
 */
export function panelState(panelHash: string, approval: PanelApproval | undefined): PanelState {
	if (!approval) return "unapproved";
	return approval.hash === panelHash ? "approved" : "stale";
}
