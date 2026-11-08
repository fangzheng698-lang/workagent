/**
 * 插件 manifest（P0）—— 插件化的第一个公开契约。
 *
 * ## 解决什么问题
 *
 * Cortex 此前的"扩展单位"有三个互不相通的通道：
 *   · 技能 —— agentDir/skills/<dir>/SKILL.md（Pi 扫描）
 *   · MCP —— agentDir/mcp.json（tool_search 按需声明）
 *   · 行为 —— userData/policy-hooks.json（user-hooks，默认关）
 *
 * 用户没法把"一组技能 + 一台 MCP + 几个生命周期钩子"当成一个东西
 * 安装、启用、停用、分享。plugin.json 把三通道装进一个目录单位。
 *
 * ## P0 的边界（刻意收窄）
 *
 * 只做「读 + 校验 + 合成装载计划」：
 *   · 不引入进程内代码执行（P2 才考虑，且届时每个回调套治理链）
 *   · 不改三条通道的既有语义 —— manifest 只是产生"额外来源"，
 *     与用户手装的东西汇合
 *   · manifest 校验失败的插件**跳过并报原因**，绝不部分装载
 *     （半装状态比不装更难排查）
 *
 * ## 安全立场
 *
 * 插件自带 hooks = 随包分发的 shell 命令，是执行入口。P0 约束：
 *   · hooks 必须显式 "enabled": true 才会被装载（继承 user-hooks 语义）
 *   · 装载计划里所有 hook 标记 source: "plugin:<id>"，运行时可审计
 *   · MCP 服务器声明照抄 mcp.json 字段格式，走既有的 tool_search 通道
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** manifest 文件名。放插件目录根部，与 package.json 无关（不要求 npm 包）。 */
export const PLUGIN_MANIFEST_FILENAME = "plugin.json";

/** 插件插件根目录名（userData 下），与技能/MCP/hooks 的既有位置区分。 */
export const PLUGINS_DIRNAME = "plugins";

export interface ManifestSkillRef {
	/** 相对插件根的技能目录名（内含 SKILL.md）。 */
	dir: string;
}

export interface ManifestMcpServer {
	/** 与 mcp.json 条目同构：command/args/env 或 url 由调用方透传。 */
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	/** 目录里展示用的一句话。 */
	description?: string;
}

export interface ManifestHook {
	event: string;
	/** 相对插件根的可执行命令（字符串形式，与 user-hooks 同语法）。 */
	command: string;
	tool?: string;
	timeoutMs?: number;
}

export interface PluginManifest {
	id: string;
	name?: string;
	description?: string;
	/** 插件版本（展示用，P0 不做兼容性判定）。 */
	version?: string;
	/** 每个通道独立开关 —— 不装就是你没勾，不是装了没生效。 */
	skills?: ManifestSkillRef[];
	mcp?: Record<string, ManifestMcpServer>;
	/** hooks 额外要求 manifest 顶层 enabled，见 loadPlugin 的返回。 */
	hooks?: { enabled?: boolean; on?: ManifestHook[] };
}

export interface ManifestIssue {
	rule: "id" | "skills" | "mcp" | "hooks" | "io";
	message: string;
}

export interface LoadedPlugin {
	ok: true;
	id: string;
	/** 插件根目录绝对路径（skill/mcp/hooks 相对路径都以它为基）。 */
	root: string;
	manifest: PluginManifest;
	/** 解析后的技能目录绝对路径列表。 */
	skillDirs: string[];
	/** 校验通过、随 manifest 启用的 hooks（manifest.hooks.enabled 为真才非空）。 */
	hooksEnabled: boolean;
	hooks: ManifestHook[];
}

export type PluginLoadResult = LoadedPlugin | { ok: false; id: string; root: string; issues: ManifestIssue[] };

/** id 约束与技能 name 同风格：小写字母数字连字符，2-64 位。 */
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** manifest 事件白名单与 user-hooks 一致（从那份清单抄，避免运行时依赖方向反转）。 */
const ALLOWED_HOOK_EVENTS = new Set([
	"session_start", "session_shutdown", "before_agent_start", "agent_end", "agent_settled",
	"turn_start", "turn_end", "tool_call", "tool_execution_end", "message_end",
	"session_before_compact", "session_compact",
]);

/** 结构校验 + 收集 issue。宽容读、严格收：任何一项不合法只记 issue，不让整个校验崩。 */
export function validateManifestShape(raw: unknown): { manifest?: PluginManifest; issues: ManifestIssue[] } {
	const issues: ManifestIssue[] = [];
	if (!raw || typeof raw !== "object") {
		return { issues: [{ rule: "id", message: "manifest 不是对象" }] };
	}
	const m = raw as Record<string, unknown>;
	const id = typeof m.id === "string" ? m.id.trim() : "";
	if (!ID_RE.test(id)) {
		issues.push({ rule: "id", message: `id 缺失或不合法（须匹配 ${ID_RE.source}）` });
		return { issues };
	}
	const manifest: PluginManifest = { id };

	if (typeof m.name === "string" && m.name.trim()) manifest.name = m.name.trim();
	if (typeof m.description === "string" && m.description.trim()) manifest.description = m.description.trim();
	if (typeof m.version === "string" && m.version.trim()) manifest.version = m.version.trim();

	// skills：数组，每项 dir 必须是安全相对路径（不允许绝对路径与 ..）
	if (m.skills !== undefined) {
		if (!Array.isArray(m.skills)) {
			issues.push({ rule: "skills", message: "skills 必须是数组" });
		} else {
			const refs: ManifestSkillRef[] = [];
			for (const s of m.skills) {
				const dir = (s as Record<string, unknown>)?.dir;
				if (typeof dir !== "string" || !dir.trim() || path.isAbsolute(dir) || dir.includes("..")) {
					issues.push({ rule: "skills", message: `技能目录引用不合法：${JSON.stringify(dir)}` });
					continue;
				}
				refs.push({ dir });
			}
			if (refs.length) manifest.skills = refs;
		}
	}

	// mcp：键为服务器名（同 id 风格约束），值同 mcp.json 条目
	if (m.mcp !== undefined) {
		if (!m.mcp || typeof m.mcp !== "object" || Array.isArray(m.mcp)) {
			issues.push({ rule: "mcp", message: "mcp 必须是对象（键为服务器名）" });
		} else {
			const out: Record<string, ManifestMcpServer> = {};
			for (const [name, v] of Object.entries(m.mcp as Record<string, unknown>)) {
				if (!ID_RE.test(name)) {
					issues.push({ rule: "mcp", message: `MCP 服务器名不合法：${name}` });
					continue;
				}
				const s = (v ?? {}) as Record<string, unknown>;
				const hasCommand = typeof s.command === "string" && s.command.trim();
				const hasUrl = typeof s.url === "string" && s.url.trim();
				if (!hasCommand && !hasUrl) {
					issues.push({ rule: "mcp", message: `MCP ${name} 缺 command 或 url` });
					continue;
				}
				const entry: ManifestMcpServer = {};
				if (hasCommand) {
					entry.command = String(s.command);
					if (Array.isArray(s.args)) entry.args = s.args.map(String);
					if (s.env && typeof s.env === "object" && !Array.isArray(s.env)) {
						entry.env = Object.fromEntries(Object.entries(s.env).map(([k, val]) => [k, String(val)]));
					}
				}
				if (hasUrl) entry.url = String(s.url);
				if (typeof s.description === "string" && s.description.trim()) entry.description = s.description.trim();
				out[name] = entry;
			}
			if (Object.keys(out).length) manifest.mcp = out;
		}
	}

	// hooks：事件必须在白名单内；命令必填；enabled 语义与 user-hooks 一致
	if (m.hooks !== undefined) {
		if (!m.hooks || typeof m.hooks !== "object" || Array.isArray(m.hooks)) {
			issues.push({ rule: "hooks", message: "hooks 必须是对象" });
		} else {
			const h = m.hooks as Record<string, unknown>;
			const hooks: ManifestHook[] = [];
			if (Array.isArray(h.on)) {
				for (const raw of h.on) {
					const e = (raw ?? {}) as Record<string, unknown>;
					const event = typeof e.event === "string" ? e.event : "";
					const command = typeof e.command === "string" ? e.command.trim() : "";
					if (!ALLOWED_HOOK_EVENTS.has(event)) {
						issues.push({ rule: "hooks", message: `hooks 事件不在白名单：${event || "(空)"}` });
						continue;
					}
					if (!command) {
						issues.push({ rule: "hooks", message: `${event} 的 hook 缺 command` });
						continue;
					}
					const hook: ManifestHook = { event, command };
					if (typeof e.tool === "string" && e.tool.trim()) hook.tool = e.tool.trim();
					if (typeof e.timeoutMs === "number" && Number.isFinite(e.timeoutMs) && e.timeoutMs > 0) {
						hook.timeoutMs = Math.min(e.timeoutMs, 60_000);
					}
					hooks.push(hook);
				}
			}
			manifest.hooks = { enabled: h.enabled === true, on: hooks };
		}
	}

	return { manifest, issues };
}

/**
 * 读单个插件目录。磁盘缺失/JSON 损坏/校验失败统一走 ok:false + issues，
 * 调用方跳过并上报，绝不部分装载。
 */
export function loadPlugin(root: string): PluginLoadResult {
	const idGuess = path.basename(root);
	const file = path.join(root, PLUGIN_MANIFEST_FILENAME);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch (e) {
		const msg = (e as Error).message;
		return { ok: false, id: idGuess, root, issues: [{ rule: "io", message: /ENOENT/.test(msg) ? `缺 ${PLUGIN_MANIFEST_FILENAME}` : `manifest 解析失败：${msg}` }] };
	}
	const { manifest, issues } = validateManifestShape(raw);
	if (!manifest) return { ok: false, id: idGuess, root, issues };

	// 技能目录必须真实存在（SKILL.md 在位），否则记 issue 跳过该项
	const skillDirs: string[] = [];
	for (const ref of manifest.skills ?? []) {
		const abs = path.resolve(root, ref.dir);
		if (!fs.existsSync(path.join(abs, "SKILL.md"))) {
			issues.push({ rule: "skills", message: `技能目录缺 SKILL.md：${ref.dir}` });
			continue;
		}
		skillDirs.push(abs);
	}

	const hooksEnabled = manifest.hooks?.enabled === true;
	const hooks = hooksEnabled ? (manifest.hooks?.on ?? []) : [];

	return { ok: true, id: manifest.id, root, manifest, skillDirs, hooksEnabled, hooks };
}

/**
 * 扫插件根目录（userData/plugins/<plugin-id>/）。
 * 目录不存在返回空 —— 没装插件是正常状态，不报错。
 */
export function listPlugins(pluginsRoot: string | undefined): { loaded: LoadedPlugin[]; failed: Array<{ id: string; root: string; issues: ManifestIssue[] }> } {
	if (!pluginsRoot || !fs.existsSync(pluginsRoot)) return { loaded: [], failed: [] };
	const loaded: LoadedPlugin[] = [];
	const failed: Array<{ id: string; root: string; issues: ManifestIssue[] }> = [];
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(pluginsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
	} catch {
		return { loaded: [], failed: [] };
	}
	for (const dir of entries) {
		const root = path.join(pluginsRoot, dir);
		const r = loadPlugin(root);
		if (r.ok) loaded.push(r);
		else failed.push({ id: r.id, root: r.root, issues: r.issues });
	}
	loaded.sort((a, b) => a.id.localeCompare(b.id));
	return { loaded, failed };
}

/** userData 下的插件根目录。 */
export function pluginsRoot(userDataDir: string | undefined): string | null {
	if (!userDataDir) return null;
	return path.join(userDataDir, PLUGINS_DIRNAME);
}

/* ─────────── P1：MCP 通道接线 ─────────── */

/** 一个待并入 mcp.json 的插件 MCP 服务器。 */
export interface PluginMcpEntry {
	/** mcp.json 里的键：`plugin/<插件id>/<服务器名>`，三层结构天然防跨插件冲突。 */
	key: string;
	/** 归属插件 id。 */
	pluginId: string;
	/** mcp.json 条目字段（与 writeMcpEntry 产物同构）。 */
	entry: {
		command?: string;
		args?: string[];
		env?: Record<string, string>;
		url?: string;
		description?: string;
		enabled: boolean;
		exposure: "deferred";
		/** 来源标记 —— 工具页/审计按这个字段识别插件注入。 */
		managedBy: string;
	};
}

/**
 * 从已装载插件收集 MCP 条目（纯函数，不写盘）。
 *
 * 为什么 key 用 `plugin/<id>/<server>` 三层：直接用服务器名会跨插件冲突
 * （两个插件都声明 `github` 时后者静默覆盖前者）；`/` 分层让冲突域锁定
 * 在单个插件内。`validateServerName` 的约束（安全标识符）只对最内层生效。
 *
 * 一律 deferred：与手装 MCP 同语义 —— 不默认占据模型上下文，
 * tool_search 按需声明。enabled 跟随 manifest（声明即启用，没有禁用态；
 * 禁用 = 用户删掉这行声明，配置即代码）。
 */
export function collectPluginMcpEntries(loaded: readonly LoadedPlugin[]): PluginMcpEntry[] {
	const out: PluginMcpEntry[] = [];
	for (const p of loaded) {
		for (const [name, srv] of Object.entries(p.manifest.mcp ?? {})) {
			out.push({
				key: `plugin/${p.id}/${name}`,
				pluginId: p.id,
				entry: {
					...(srv.command ? { command: srv.command } : {}),
					...(srv.args?.length ? { args: srv.args } : {}),
					...(srv.env && Object.keys(srv.env).length ? { env: srv.env } : {}),
					...(srv.url ? { url: srv.url } : {}),
					...(srv.description ? { description: srv.description } : {}),
					enabled: true,
					exposure: "deferred",
					managedBy: `plugin:${p.id}`,
				},
			});
		}
	}
	return out;
}

/**
 * 把插件 MCP 条目并入 mcp.json（读-改-原子写，与 writeMcpEntry 同纪律）。
 *
 * 同步规则：`plugin/` 前缀的键**以本次收集结果为准**——上次有、这次没有
 * 的键会被清掉（插件删了声明，残留配置就是幽灵服务器）。非 `plugin/`
 * 键（用户手装的）一律不碰。
 */
export function mergePluginMcpEntries(
	configPath: string,
	entries: readonly PluginMcpEntry[],
): { ok: true; merged: number; removed: number } | { ok: false; error: string } {
	let doc: { mcpServers?: Record<string, unknown> } = {};
	if (fs.existsSync(configPath)) {
		try {
			const raw = fs.readFileSync(configPath, "utf-8");
			doc = raw.trim() ? (JSON.parse(raw) as { mcpServers?: Record<string, unknown> }) : {};
		} catch (e) {
			return { ok: false, error: `mcp.json 解析失败：${(e as Error).message}` };
		}
	}
	if (!doc.mcpServers || typeof doc.mcpServers !== "object") doc.mcpServers = {};
	const servers = doc.mcpServers as Record<string, unknown>;

	let removed = 0;
	for (const key of Object.keys(servers)) {
		if (key.startsWith("plugin/") && !entries.some((e) => e.key === key)) {
			delete servers[key];
			removed += 1;
		}
	}
	for (const e of entries) {
		servers[e.key] = e.entry;
	}
	if (entries.length === 0 && removed === 0) return { ok: true, merged: 0, removed: 0 };

	try {
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		const tmp = `${configPath}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf-8");
		fs.renameSync(tmp, configPath);
		return { ok: true, merged: entries.length, removed };
	} catch (e) {
		return { ok: false, error: `写入失败：${(e as Error).message}` };
	}
}
