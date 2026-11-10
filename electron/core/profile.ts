/**
 * 启动 profile —— Cortex 定位为独立工业级产品后的第一道分叉。
 *
 * ## 为什么需要这个模块
 *
 * Cortex 此前所有启动路径都假定「企业租户在场」：无 tenantId 即
 * fail-closed（`pi-runtime.start()` 抛错）、工作区必须落在
 * `{tenant}/_conversations/{conv}` 下、自治度四档是必填概念。
 * 对企业交付这是对的；对个人用户这是第一秒就撞墙 —— 打开应用
 * 只会看到一句「需要 tenantId + conversationId」。
 *
 * 现在的语义：
 *
 *   · `personal`（默认）—— 无租户概念。工作区 = `~/{CortexWorkspace}/local`，
 *     会话目录 = `local/_conversations/{conv}`。不查租户、不弹企业概念，
 *     企业治理模块（plugins/enterprise/）不接线。
 *   · `enterprise` —— 现有全部行为原样保留：租户隔离、fail-closed、
 *     审批规则、goal、审计。由 `CEREBRO_PROFILE=enterprise` 或
 *     `CEREBRO_TENANT_ID` 在场触发（有租户环境变量就是企业部署）。
 *
 * ## 为什么是纯函数
 *
 * profile 判定错 = 整个产品开错门，而且错误只会在启动后很远的地方
 * （审批闸不弹、路径越界）显形。判定必须能脱离 Electron 单测直接跑。
 */

export type CortexProfile = "personal" | "enterprise";

/** 判定输入 —— 只看环境与显式传入，不读设置文件（设置在 settings-store 层）。 */
export interface ProfileInput {
	/** 显式指定（main 里调用方可直接点名），优先于环境推断。 */
	explicit?: string;
	/** CEREBRO_PROFILE 环境变量值。 */
	envProfile?: string;
	/** CEREBRO_TENANT_ID 环境变量值 —— 历史上被视为企业部署信号（见下方注释，已降级）。 */
	envTenantId?: string;
	/** 进程参数里显式传入的租户（IPC opts），非空即企业语义。 */
	optsTenantId?: string;
}

/** 解析 profile。未知值不猜 —— 回退默认 personal，宁开错门给人用，不给机器开暗门。 */
export function resolveProfile(input: ProfileInput): CortexProfile {
	const explicit = String(input.explicit || "").trim().toLowerCase();
	if (explicit === "enterprise") return "enterprise";
	if (explicit === "personal") return "personal";
	const env = String(input.envProfile || "").trim().toLowerCase();
	if (env === "enterprise") return "enterprise";
	if (env === "personal") return "personal";
	/**
	 * 租户环境变量的判据**已降级**（ADR-0016 §2.6）。
	 *
	 * 原本是「`CEREBRO_TENANT_ID` 在场 ⇒ enterprise」。账户体系上线后，
	 * 个人账户也会有非空的用户标识 —— 那时这条判据会把**每个个人用户**
	 * 都误判成企业部署，后果是 personal 分支的兜底（`local/` 落点、
	 * 不查租户、不接线企业治理）全部失效，个人用户反而撞回
	 * 「需要 tenantId + conversationId」那堵墙。
	 *
	 * 所以：
	 *   · `local`（个人占位）**绝不**翻转 profile —— 它是个人账户的落点，
	 *     不是企业信号。这一条是本次修改的实际目的。
	 *   · 其它非空租户仍然视为企业：历史部署与 e2e 都依赖它，直接删掉
	 *     会让企业行为静默变成个人行为（那比误判更危险）。
	 *   · 新代码不要依赖这条判据。企业部署请显式设 `CEREBRO_PROFILE=enterprise`。
	 */
	const envTenant = String(input.envTenantId || "").trim();
	if (envTenant && envTenant !== PERSONAL_TENANT) return "enterprise";
	// 仅 IPC opts 带租户不足以翻转全局 profile（e2e 会用），但也不算个人语义；
	// 这里不使用它 —— profile 是进程级常量，opts 级租户由 enterprise 路径自己消费。
	return "personal";
}

/** personal 模式的会话归属占位租户 —— 只用于路径拼装，不向模型/界面暴露。 */
export const PERSONAL_TENANT = "local";
