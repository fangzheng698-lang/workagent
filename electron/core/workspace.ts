/**
 * 会话工作区解析 —— Pi 与 Cerebro 的路径语义对齐层。
 *
 * ## 为什么需要这一层
 *
 * Pi 的 `cwd` 语义是「pi 自己的会话目录」（`~/.pi/...`），而 Cerebro 的会话产物
 * 落在 `~/CerebroWorkspace/{tenant}/_conversations/{conv}/`。两者不是同一个东西。
 *
 * 若不映射，会出现「文件写到 Pi 目录、命令跑在 Cerebro 目录」——
 * 这正是 2026-10-19 在 Cerebro 内部刚修完的那类缺陷
 * （write_file / code_edit / shell 三个工具对默认目录给出三种答案），
 * 换到新架构里绝不能重演。
 *
 * ## 与 Python / Go 同源（三处必须算出同一个字符串）
 *
 * 权威实现：`server-python/cerebro_engine/tools/project.py`
 *   · `session_workspace()`            — 优先级与回落
 *   · `_safe_conversation_component()` — 清洗规则
 * Go 侧 `sessionWorkspaceFor()` 是第二处复刻（trace 写 cwd 用）。
 * 本文件是第三处。任何一处漂移，同一条任务在审计里就会出现两个 cwd。
 *
 * 对齐清单（逐条对照 Python，勿凭直觉"优化"）：
 *   1. 会话 ID 清洗：**只保留 [A-Za-z0-9_-]**，其余→`_`；trim `._-`；截断 96
 *      （注意：与租户清洗不同，这里**不含点**）
 *   2. 无租户 → 返回空串（fail-closed），**不是**回落卷根
 *   3. 有租户无会话 → 租户根
 *   4. 有租户有会话 → `{ws}/{tenant}/_conversations/{conv}`
 *   5. 显式项目根优先（对应 Python 侧「会话绑定」；Python 用 Redis，
 *      Pi 场景由调用方显式传入，因为 Pi 进程不连 Cerebro 的 Redis）。
 *      项目根只确定归属，不代替会话目录：有会话时必须再进
 *      `{project}/_conversations/{conv}`，否则同项目的多个对话会共用
 *      一份会话文件。无会话边界时 fail-closed，不退回共享项目根。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Cortex 的 workspace 在宿主上的挂载点。
 *
 * ## 为什么优先沿用 `CerebroWorkspace`
 *
 * 项目从 Cerebro 改名为 Cortex，但**磁盘上的工作区已经装满了真实数据**
 * （会话目录、交付物、记忆文件）。如果这里直接换成 `CortexWorkspace`，
 * 用户升级后会发现「所有会话和历史产物都不见了」——实际东西还在旧目录里，
 * 只是路径变了。
 *
 * 所以策略是「向后兼容优先」：
 *   1. 显式 env（`CEREBRO_WORKSPACE_HOST`）最高优先 —— e2e / 部署不变
 *   2. 若 `~/CortexWorkspace` 已存在 → 用它（用户已在新版本上新建过数据）
 *   3. 否则若 `~/CerebroWorkspace` 存在 → 继续用旧目录（老用户零迁移）
 *   4. 全新安装 → 用新的 `~/CortexWorkspace`
 *
 * 注意：这里刻意**不做目录复制** —— 工作区可能有几十 GB，
 * 复制既慢又会分裂成两份互相看不见的数据。
 */
function resolveWorkspaceRoot(): string {
	const home = process.env.HOME || "";
	const next = path.join(home, "CortexWorkspace");
	const legacy = path.join(home, "CerebroWorkspace");
	try {
		if (fs.existsSync(next)) return next;
		if (fs.existsSync(legacy)) return legacy;
	} catch {
		/* 读不到就当不存在，走全新安装分支 */
	}
	return next;
}

/**
 * 工作区根目录（模块加载时求值一次）。
 *
 * ⚠️ 这个值**只在这里算一次**，之后整个进程不再重算。所以"运行时新建了
 * `~/CortexWorkspace`"不会让本次进程切换目录 —— 但它会让**下次启动**切走。
 * 这就是下面那条告警存在的原因。
 */
export const CEREBRO_WORKSPACE = process.env.CEREBRO_WORKSPACE_HOST || resolveWorkspaceRoot();

/**
 * 一次性告警：当前在跑**旧工作区名**，而新名字的目录迟早会出现。
 *
 * ## 为什么必须喊出来（2026-11-12 用户核对时暴露的风险）
 *
 * 回退逻辑本身是对的（老用户零迁移），但它是**静默**的。用户日常只会看到
 * "会话在侧栏里"，看不到目录名。一旦某个时刻 `~/CortexWorkspace` 被建出来
 * （新装一个别的构建、手工 mkdir、某个脚本按新名字写文件），下次启动就会
 * 切到那个**空的**新根 —— 表现是"所有历史会话和记忆一夜之间消失了"，
 * 而数据其实完好地躺在旧目录里。这种事故排查成本极高（先怀疑数据损坏，
 * 最后才发现只是换了路径）。
 *
 * 所以这里只做一件事：让它在日志里显形。不迁移、不复制、不改行为 ——
 * 决策留给用户，因为搬 500MB+ 工作区不是启动路径该偷偷做的事。
 */
function warnIfOnLegacyRoot(root: string): void {
	if (process.env.CEREBRO_WORKSPACE_HOST) return;
	const home = process.env.HOME || "";
	if (!home) return;
	if (root !== path.join(home, "CerebroWorkspace")) return;
	const shadow = path.join(home, "CortexWorkspace");
	if (fs.existsSync(shadow)) return;
	console.warn(
		`[workspace] 正在使用旧工作区根 ${root}（兼容模式）。` +
			`一旦创建 ${shadow}，下次启动会切过去，历史会话/记忆将"看不见"（数据仍在旧目录）。` +
			`确定性避免方式：设置 CEREBRO_WORKSPACE_HOST=${root}`,
	);
}

warnIfOnLegacyRoot(CEREBRO_WORKSPACE);

/**
 * 双 profile 迁移前，主进程给**所有**用户硬编码的兜底租户。
 *
 * 出处：`main.ts` 在 `ced9572` 之前写着
 * `tenantId: process.env.CEREBRO_TENANT_ID || "tenant-east-gov"`。
 * 也就是说没有显式租户的人，会话都被写到 `{卷根}/tenant-east-gov/_conversations/`。
 *
 * 该提交把兜底摘掉、改落 `{卷根}/local/`，但列表侧没跟上，于是个人用户的
 * 历史会话在侧栏「整批消失」。列表读取要用这个常量回溯旧落点。
 *
 * **只用于读，不用于写**：新会话一律进 `local/`。也不拿它当租户身份。
 */
export const LEGACY_DEFAULT_TENANT = "tenant-east-gov";

/**
 * personal 模式下，同一会话 id 在多份目录里选真实落点。
 *
 * ## 为什么需要（2026-11-12 用户实测故障）
 *
 * 旧兜底租户（`tenant-east-gov`）里的历史会话会列在侧栏。点击切换时
 * `sessionWorkspace()` 按 ⓪ 分支算出 `local/_conversations/{id}` ——
 * 那里通常**没有**这个 id 的目录。runtime.start() 的 session_start
 * 事件会把 `trace.jsonl` 写进一个**凭空新建的空目录**：
 *
 *   · 侧栏 toast 说「已切换到会话」，右侧却空白（历史读不到）；
 *   · 每点一次旧会话就多一个空壳目录，越点越多；
 *   · 下次再点这条会话，新空壳（mtime 更新）反而排在真目录前面。
 *
 * 判据与 `listConversations` 的去重口径一致：**同一 id 的多份目录里，
 * 有 session jsonl 的那份是真实落点**；其次优先当前租户，最后才轮到
 * 旧兜底租户。只在 personal 语义下生效（tenant 非空时不掺和，
 * 企业隔离边界一字不动）。找不到任何真实目录时返回空串，
 * 调用方按「隔离不可用」原样处理 —— 这里不做兜底建目录。
 *
 * **只用于已存在会话的解析，不用于新会话**：新建会话没有历史目录，
 * 沿用 `sessionWorkspace()` 的正常落点（local/）。
 */
export function resolveExistingWorkspace(ctx: WorkspaceContext): string {
	const base = sessionWorkspace(ctx);
	if (!base) return "";
	/* 企业语义不参与：tenant 显式非空时行为与原来完全一致 */
	if (String(ctx.tenantId || "").trim()) return base;
	const conv = safeConversationComponent(ctx.conversationId);
	if (!conv) return base;

	const volume = CEREBRO_WORKSPACE;
	const candidates = [
		path.join(volume, "local", IMPLICIT_SUBDIR, conv),
		path.join(volume, LEGACY_DEFAULT_TENANT, IMPLICIT_SUBDIR, conv),
	];
	const hasSession = (dir: string): boolean => {
		try {
			const files = fs.readdirSync(path.join(dir, ".cerebro", "sessions"))
				.filter((f) => f.endsWith(".jsonl"));
			return files.length > 0;
		} catch {
			return false;
		}
	};
	const exists = (dir: string): boolean => {
		try {
			return fs.statSync(dir).isDirectory();
		} catch {
			return false;
		}
	};
	/* ① 有 session 文件的目录胜出（多个时取 mtime 新的） */
	const withSession = candidates
		.filter(hasSession)
		.map((dir) => ({ dir, mtime: fs.statSync(dir).mtimeMs }))
		.sort((a, b) => b.mtime - a.mtime);
	if (withSession.length > 0) return withSession[0].dir;
	/* ② 没有任何 session：已存在的目录里挑一个（空壳也被认，行为与旧行为衔接） */
	const present = candidates.filter(exists);
	if (present.length > 0) return present[0];
	/* ③ 两处都不存在：新会话，回到正常落点 */
	return base;
}

/** 隐式会话目录的子目录名，与 Python `_IMPLICIT_PROJECT_SUBDIR` 一致。 */
const IMPLICIT_SUBDIR = "_conversations";

/** 会话 id 清洗后的最大长度，与 Python 的 `[:96]` 一致。 */
const MAX_CONV_COMPONENT = 96;

/** 视为「共享卷根」的前缀：落在其下即需重定位到会话内。 */
const VOLUME_ROOT_PREFIXES = ["/workspace"];

export type WorkspaceContext = {
	/** 租户 ID。空则返回空串（fail-closed，不猜）。 */
	tenantId: string;
	/** 会话 ID。空则退化为租户根。 */
	conversationId: string;
	/**
	 * 显式项目根（对应 Python 侧的「会话绑定」）。
	 * Pi 进程不连 Cerebro 的 Redis，故由调用方显式给出。
	 * 它是项目归属，不是会话工作区；会话工作区还要追加会话目录。
	 */
	projectRoot?: string;
};

/**
 * 计算会话工作区（宿主绝对路径）。
 *
 * 与 Python `session_workspace()` 同规则。**无法构造时返回空串**——
 * 调用方必须把「空串」当作「会话隔离不可用」处理，而不是当成卷根。
 * 返回卷根会让产物散落，正是本次要消除的行为。
 */
export function sessionWorkspace(ctx: WorkspaceContext): string {
	const tenant = String(ctx.tenantId || "").trim();
	const conv = safeConversationComponent(ctx.conversationId);

	// ⓪ personal profile：无租户概念，落到卷根的 local/ 隔离区。
	//    会话边界仍然保留（_conversations/{conv}），只是不再要求租户在场。
	//    路径形状与租户路径同构，企业数据（{tenant}/）不会被个人会话触碰。
	if (!tenant) {
		if (!conv) return "";
		return path.join(CEREBRO_WORKSPACE, "local", IMPLICIT_SUBDIR, conv);
	}

	// ① 显式项目根（对应 Python 的会话绑定优先级）
	if (ctx.projectRoot && tenant) {
		const resolved = path.resolve(CEREBRO_WORKSPACE, ctx.projectRoot);
		// 越界防护与 Python 的 realpath 前缀校验同构
		if (isUnder(resolved, CEREBRO_WORKSPACE)) {
			/**
			 * 项目根是共享边界，不是某一个对话的工作区。
			 * 同一项目里的多个对话必须各自落到 `_conversations/{id}`，
			 * 会话文件、工具 cwd 和产物才不会互相覆盖。
			 * 没有可安全使用的会话 id 时不能退回项目根：那正是旧缺陷。
			 */
			if (!conv) return "";
			return path.join(resolved, IMPLICIT_SUBDIR, conv);
		}
	}

	// ② 无租户 + 无会话：personal 已在上面处理；这里只剩「企业模式缺会话 id」
	//    —— 企业语义下 fail-closed 保留（上一步 ⓪ 已经接走 personal 分支，
	//    走到这里必然 tenantId 非空，不会误伤个人用户）。
	if (!tenant) return "";

	const tenantRoot = path.join(CEREBRO_WORKSPACE, tenant);

	// ③ 无会话：租户根
	if (!conv) return tenantRoot;

	// ④ 隐式会话目录
	return path.join(tenantRoot, IMPLICIT_SUBDIR, conv);
}

/**
 * 路径归一的两种档位。与 Python `resolve_session_workspace(..., mode=)` 对齐，
 * 但**拒绝范围有意不同**（见下方）。
 *
 *   · `anchor` —— 一切越界都**钳制**到会话内（`..` 逃逸 → basename；
 *                 卷内其它位置 → 重定位；卷外路径 → 原样放行交上层判定）
 *   · `strict` —— **卷外路径**与**借 `..` 逃出卷根**一律拒绝；
 *                 但「卷内、非本会话」仍会重定位后放行（不拒绝）
 *
 * ## strict 为什么不连「卷内非本会话」一起拒绝
 *
 * Python 侧 strict 用于**写**操作，拒绝是对的：写入卷根就是落错地方。
 * Pi 这批是**只读**工具，模型写 `/workspace/stats.py` 是最常见的路径形式；
 * 若因"它给的是卷根"就报错，工具直接不可用（模型只会重试同一个路径）。
 * 安全判据应是「最终落点是否在会话内」——在，就没越过隔离边界。
 *
 * ## Pi 为什么必须用 strict
 *
 * Pi 没有 Python 侧"设备通道 + HITL 授权门"那一层兜底，文件工具直接读写
 * 宿主 fs。`/etc/passwd` 这类卷外路径必须当场拒绝，不能放行。
 */
export type ResolveMode = "anchor" | "strict";

/**
 * 把外部传入的路径归一为会话内的实际路径（anchor 语义，与 Python 默认档一致）。
 *
 * 三种输入语义：
 *   · 相对路径          → 相对于会话目录（`..` 逃逸钳回 basename）
 *   · `/workspace/...`  → 卷根语义，重定位到会话内
 *   · 会话内绝对路径    → 原样
 *   · 其它绝对路径      → **原样返回**（Python 侧交设备通道判定）
 *
 * 需要 fail-closed 的场景请用 `resolvePathStrict`。
 *
 * **无法确定工作区时返回空串**，调用方必须把空串当"隔离不可用"处理。
 */
export function resolvePath(rawPath: string, ctx: WorkspaceContext): string {
	const out = resolve(rawPath, ctx, "anchor");
	return out.path;
}

/**
 * 严格档：任何落在会话目录之外的路径都**抛错**，不钳制、不放行。
 *
 * 与 Python `mode="strict"` 对应。Pi 的文件工具必须用这个。
 */
export function resolvePathStrict(rawPath: string, ctx: WorkspaceContext): string {
	const out = resolve(rawPath, ctx, "strict");
	// 空 base（无租户/会话）与越界同样必须拒绝 —— 两者都是"隔离不可用"
	if (out.rejected || !out.path) {
		throw new Error(out.note || `无法确定会话工作区：拒绝访问 ${rawPath}`);
	}
	return out.path;
}

type ResolveOutcome = { path: string; note: string; rejected?: boolean };

/**
 * 唯一的路径归一实现。两个导出函数只是它的两档薄封装 —— 规则只有一份，
 * 避免"anchor 与 strict 各写一遍然后慢慢漂移"。
 */
function resolve(rawPath: string, ctx: WorkspaceContext, mode: ResolveMode): ResolveOutcome {
	/**
	 * base 用「已存在会话的真实落点」而不是盲算：
	 * personal 模式下旧会话可能真实落在旧兜底租户目录，base 算错会让
	 * 相对路径重定位到 local 的空目录（2026-11-12 实测）。找不到历史目录
	 * 时 resolveExistingWorkspace 原样返回 sessionWorkspace 的结果，
	 * 新会话行为不变。
	 */
	const base = resolveExistingWorkspace(ctx);
	if (!base) return { path: "", note: "无法确定会话工作区（缺少 tenant/conversation）" };

	const raw = String(rawPath || "").trim();
	if (!raw) return { path: base, note: "" };

	// ① 相对路径 → 落到会话目录下
	if (!path.isAbsolute(raw)) {
		const joined = path.resolve(base, raw);
		if (isUnder(joined, base)) return { path: joined, note: "" };
		// `..` 跳出会话目录：与 Python 一致，钳回 basename
		const clamped = path.join(base, path.basename(raw));
		if (mode === "strict") {
			return {
				path: "",
				note: `路径越界（相对路径逃逸会话目录）：${raw}；本会话只能访问 ${base} 之内`,
				rejected: true,
			};
		}
		return { path: clamped, note: `路径 ${raw} 越出会话工作区，已归一为 ${clamped}` };
	}

	// ② 先归一 `..`，否则 `/base/../etc/shadow` 会被 isUnder 误判
	const normalized = path.resolve(raw);

	// ③ 已在会话内 → 原样
	if (isUnder(normalized, base)) return { path: normalized, note: "" };

	// ④ 卷根语义判定：**同时看原始前缀与归一后位置**（与 Python 判据一致）
	const rawInVolume = VOLUME_ROOT_PREFIXES.some(
		(p) => normalized === p || normalized.startsWith(p + "/"),
	);
	const startsWithVolume = VOLUME_ROOT_PREFIXES.some(
		(p) => raw === p || raw.startsWith(p + "/"),
	);

	if (!rawInVolume && !startsWithVolume) {
		// ⑤ 真正的卷外路径（`/etc/passwd`、Pi 的 `~/.pi/...`、用户真机路径）
		//    Python 原样放行交设备通道；Pi 无该通道 → strict 档拒绝
		if (mode === "strict") {
			return {
				path: "",
				note:
					`路径越界（不在会话目录也不在共享卷根内）：${raw}；` +
					`本会话只能访问 ${base} 之内`,
				rejected: true,
			};
		}
		return { path: normalized, note: "" };
	}

	// ⑥ 原始在卷内、归一后跑出卷根 = 借 `..` 显式逃逸
	if (!rawInVolume) {
		if (mode === "strict") {
			return {
				path: "",
				note: `路径越界（借 \`..\` 逃出共享卷根）：${raw}；本会话只能访问 ${base} 之内`,
				rejected: true,
			};
		}
		const clamped = path.join(base, path.basename(normalized));
		return { path: clamped, note: `路径 ${raw} 借 \`..\` 逃出共享卷根，已钳回 ${clamped}` };
	}

	// ⑦ 卷内但不在会话内 → 剥掉卷根、租户前缀、`_conversations/{conv}` 后重定位
	let rel = normalized;
	const rootPrefix = VOLUME_ROOT_PREFIXES.find((p) => normalized === p || normalized.startsWith(p + "/"));
	if (rootPrefix) rel = normalized.slice(rootPrefix.length).replace(/^\/+/, "");

	if (rel === tenant(ctx)) {
		rel = "";
	} else if (rel.startsWith(tenant(ctx) + "/")) {
		rel = rel.slice(tenant(ctx).length + 1);
	}
	const convPrefix = `${IMPLICIT_SUBDIR}/${safeConversationComponent(ctx.conversationId)}`;
	if (rel === convPrefix) {
		rel = "";
	} else if (rel.startsWith(convPrefix + "/")) {
		rel = rel.slice(convPrefix.length + 1);
	}

	const target = rel ? path.join(base, rel) : base;
	if (!isUnder(target, base)) {
		// rel 里还有 `..`（防御分支，正常路径不会到这里）
		if (mode === "strict") {
			return {
				path: "",
				note: `路径越界（归一后仍逃逸会话目录）：${raw}；本会话只能访问 ${base} 之内`,
				rejected: true,
			};
		}
		const clamped = path.join(base, path.basename(normalized));
		return { path: clamped, note: `路径 ${raw} 已钳回 ${clamped}` };
	}

	// ⑦ 结果落在会话内 → 两档都接受（重定位成功）
	//
	// ★ 这里 strict **不拒绝**，与 Python 的 strict 有意不同：
	//   Python strict 的用途是「禁止写到会话外」，用于写操作，拒绝是对的；
	//   Pi 这批是**只读**工具，模型传 `/workspace/stats.py` 是最常见的写法，
	//   若因为"它写的是卷根"就报错，工具会变得不可用（模型只会反复重试）。
	//   我们的判据是"最终落点是否在会话内"——在，就安全。
	//   真正需要拒绝的是 ⑤ ⑥ 两种「卷外 / 借 .. 逃出卷根」，已在上方处理。
	const note =
		normalized === target ? "" : `已将 ${raw} 重定位到本会话工作区 ${target}`;
	return { path: target, note };
}

/** 确保目录存在（会话目录首次使用时需要建出来）。 */
export function ensureDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
}

/** `child` 是否在 `parent` 之内（含相等）。用 relative 判断，不受前缀歧义影响。 */
export function isUnder(child: string, parent: string): boolean {
	if (!child || !parent) return false;
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function tenant(ctx: WorkspaceContext): string {
	return String(ctx.tenantId || "").trim();
}

/**
 * 会话 ID → 安全目录名。
 *
 * **严格照抄** Python `_safe_conversation_component`：
 *   · 只保留 `[A-Za-z0-9_-]`，其余替换为 `_`（注意不含点）
 *   · trim 两端 `._-`
 *   · 截断 96
 *
 * 与租户清洗规则**不同**（租户允许点），不要合并两者。
 */
export function safeConversationComponent(conversationId: string): string {
	const raw = String(conversationId || "").trim();
	const safe = Array.from(raw)
		.map((ch) => (/[A-Za-z0-9_-]/.test(ch) ? ch : "_"))
		.join("");
	return safe.replace(/^[._-]+|[._-]+$/g, "").slice(0, MAX_CONV_COMPONENT);
}
