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
import * as crypto from "node:crypto";
import { inferSkillDomain, SKILL_DOMAIN_LABELS } from "./skill-domains.js";

/** manifest 文件名。放插件目录根部，与 package.json 无关（不要求 npm 包）。 */
export const PLUGIN_MANIFEST_FILENAME = "plugin.json";

/** 插件插件根目录名（userData 下），与技能/MCP/hooks 的既有位置区分。 */
export const PLUGINS_DIRNAME = "plugins";

/** 插件技能允许声明的域。与技能过滤同一张表，不另造一套名字。 */
const KNOWN_SKILL_DOMAINS = new Set<string>(SKILL_DOMAIN_LABELS.map((d) => d.id));

export interface ManifestSkillRef {
	/** 相对插件根的技能目录名（内含 SKILL.md）。 */
	dir: string;
	/**
	 * 必填。没写就记失败，不放进 general。
	 * general 可以显式写，但不能靠缺省混进每个智能体。
	 */
	domain: string;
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

export interface ManifestPanel {
	/** 插件内唯一。 */
	id: string;
	/** 侧边栏标签文案。 */
	title: string;
	/** 相对插件根的 HTML 入口（sandbox iframe 加载）。 */
	entry: string;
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
	/**
	 * 面板通道：插件可以给用户界面加侧边栏页面。
	 *
	 * ⚠️ 装 ≠ 批。面板要出现在 UI，还必须过「逐版本审批」——见
	 * core/panel-approvals.ts：审批记录 entry 的 sha256，文件一变
	 * 状态即回 stale，面板从 UI 消失，需要重新审批。随时可撤销。
	 */
	panels?: ManifestPanel[];
}

export interface ManifestIssue {
	rule: "id" | "skills" | "mcp" | "hooks" | "panels" | "io";
	message: string;
}

/** loadPlugin 解析后的面板：entry 绝对路径 + 内容 sha256（审批判定依据）。 */
export interface LoadedPanel {
	id: string;
	title: string;
	/** 入口 HTML 绝对路径。只经「已审批」校验后交给 iframe 加载。 */
	abs: string;
	/** entry 文件内容的 sha256。文件一变就失效，这就是逐版本审批的判据。 */
	hash: string;
}

export interface LoadedPlugin {
	ok: true;
	id: string;
	/** 插件根目录绝对路径（skill/mcp/hooks 相对路径都以它为基）。 */
	root: string;
	manifest: PluginManifest;
	/** 解析后的技能目录绝对路径列表。 */
	skillDirs: string[];
	/** 域契约已经成立、SKILL.md 也在的技能。过滤索引用它，不靠猜。 */
	skills: PluginSkillRecord[];
	/** 不致命的问题（缺技能文件、缺域）。插件仍装载，但快照必须能看见。 */
	issues: ManifestIssue[];
	/** 校验通过、随 manifest 启用的 hooks（manifest.hooks.enabled 为真才非空）。 */
	hooksEnabled: boolean;
	hooks: ManifestHook[];
	/** 解析后的面板（entry 存在且 hash 已算）。出现 ≠ 已审批，审批状态在 panel-approvals。 */
	panels: LoadedPanel[];
}

export interface PluginSkillRecord {
	dir: string;
	abs: string;
	domain: string;
	/** frontmatter name；没有时用目录名，供域索引按两个键回查。 */
	name: string;
}

export interface PluginStatusItem {
	id: string;
	name: string;
	/** manifest 能装载。false 表示整包没进去。 */
	loaded: boolean;
	issues: string[];
	skills: Array<{ dir: string; domain: string; loaded: boolean }>;
	mcp: Array<{ name: string; state: "deferred" }>;
	hooksDeclared: number;
	hooksEnabled: boolean;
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
				const domain = String((s as Record<string, unknown>)?.domain ?? "").trim().toLowerCase();
				if (!KNOWN_SKILL_DOMAINS.has(domain)) {
					issues.push({
						rule: "skills",
						message: domain
							? `技能 ${dir} 的 domain 不在已知域里：${domain}`
							: `技能 ${dir} 缺 domain。不写就不会装，避免掉进 general 后每个智能体都看见。`,
					});
					continue;
				}
				refs.push({ dir, domain });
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

	// panels：id 合法、title 必填、entry 必须是安全的相对 .html 路径（iframe 只吃 HTML）
	if (m.panels !== undefined) {
		if (!Array.isArray(m.panels)) {
			issues.push({ rule: "panels", message: "panels 必须是数组" });
		} else {
			const seen = new Set<string>();
			const panels: ManifestPanel[] = [];
			for (const raw of m.panels) {
				const p = (raw ?? {}) as Record<string, unknown>;
				const pid = typeof p.id === "string" ? p.id.trim() : "";
				const title = typeof p.title === "string" ? p.title.trim() : "";
				const entry = typeof p.entry === "string" ? p.entry.trim() : "";
				if (!ID_RE.test(pid)) {
					issues.push({ rule: "panels", message: `面板 id 不合法：${pid || "(空)"}` });
					continue;
				}
				if (seen.has(pid)) {
					issues.push({ rule: "panels", message: `面板 id 重复：${pid}` });
					continue;
				}
				if (!title) {
					issues.push({ rule: "panels", message: `面板 ${pid} 缺 title` });
					continue;
				}
				if (!entry || path.isAbsolute(entry) || entry.includes("..") || !entry.toLowerCase().endsWith(".html")) {
					issues.push({ rule: "panels", message: `面板 ${pid} 的 entry 不合法（须为插件内的相对 .html 路径）：${entry}` });
					continue;
				}
				seen.add(pid);
				panels.push({ id: pid, title, entry });
			}
			if (panels.length) manifest.panels = panels;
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
	const skills: PluginSkillRecord[] = [];
	for (const ref of manifest.skills ?? []) {
		const abs = path.resolve(root, ref.dir);
		const skillMd = path.join(abs, "SKILL.md");
		if (!fs.existsSync(skillMd)) {
			issues.push({ rule: "skills", message: `技能目录缺 SKILL.md：${ref.dir}` });
			continue;
		}
		skills.push({
			dir: ref.dir,
			abs,
			domain: ref.domain,
			name: readDeclaredSkillName(skillMd) || path.basename(abs),
		});
	}
	const skillDirs = skills.map((s) => s.abs);

	const hooksEnabled = manifest.hooks?.enabled === true;
	const hooks = hooksEnabled ? (manifest.hooks?.on ?? []) : [];

	// 面板：entry 必须真实存在（hash 才有意义）。缺文件记 issue 跳过该项，
	// 插件其余部分照常装载 —— 与 skills 的处理同一纪律。
	const panels: LoadedPanel[] = [];
	for (const ref of manifest.panels ?? []) {
		const abs = path.resolve(root, ref.entry);
		if (!fs.existsSync(abs)) {
			issues.push({ rule: "panels", message: `面板 ${ref.id} 的 entry 文件不存在：${ref.entry}` });
			continue;
		}
		const hash = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
		panels.push({ id: ref.id, title: ref.title, abs, hash });
	}

	return { ok: true, id: manifest.id, root, manifest, skillDirs, skills, issues, hooksEnabled, hooks, panels };
}

function readDeclaredSkillName(skillMd: string): string {
	try {
		const head = fs.readFileSync(skillMd, "utf-8").replace(/^\uFEFF/, "").slice(0, 512);
		const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
		const m = fm && /^\s*name\s*:\s*(.+)$/m.exec(fm[1]);
		return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
	} catch {
		return "";
	}
}

/**
 * 插件技能的域索引。frontmatter 没标时，过滤用这张表，不再掉进 general。
 * 键同时放目录名和 frontmatter name，因为两者经常不一致。
 */
export function pluginSkillDomainIndex(loaded: readonly LoadedPlugin[]): Record<string, string> {
	const index: Record<string, string> = {};
	for (const p of loaded) {
		for (const s of p.skills) {
			index[path.basename(s.abs)] = s.domain;
			if (s.name) index[s.name] = s.domain;
		}
	}
	return index;
}

/** 设置页用的只读快照。目录不存在就是空列表，不是故障。 */
export function snapshotPlugins(pluginsRootDir: string | undefined): PluginStatusItem[] {
	const { loaded, failed } = listPlugins(pluginsRootDir);
	const items: PluginStatusItem[] = loaded.map((p) => ({
		id: p.id,
		name: p.manifest.name || p.id,
		loaded: true,
		issues: p.issues.map((i) => i.message),
		skills: p.skills.map((s) => ({ dir: s.dir, domain: s.domain, loaded: true })),
		mcp: Object.keys(p.manifest.mcp ?? {}).map((name) => ({ name, state: "deferred" as const })),
		hooksDeclared: p.manifest.hooks?.on?.length ?? 0,
		hooksEnabled: p.hooksEnabled,
	}));
	for (const f of failed) {
		items.push({
			id: f.id,
			name: f.id,
			loaded: false,
			issues: f.issues.map((i) => i.message),
			skills: [],
			mcp: [],
			hooksDeclared: 0,
			hooksEnabled: false,
		});
	}
	items.sort((a, b) => a.id.localeCompare(b.id));
	return items;
}

/**
 * 只改 hooks.enabled。不改命令、不在安装时偷偷关掉。
 * 没声明钩子就拒绝，避免造出一个开着但没有命令的空开关。
 */
const FOREIGN_RUNTIME_FILES = ["cordis.patch.yml", "cordis.patch.yaml"];

export interface ForeignImportReport {
	/** 写成了 Cortex 清单。没有可搬的技能时为 false。 */
	adapted: boolean;
	id: string;
	skills: Array<{ dir: string; domain: string; name: string }>;
	/** 看见了但没执行、没搬的东西。 */
	skipped: string[];
}

/**
 * 把 DeepSeek Harness / 只有技能目录的仓库收成 Cortex 清单。
 *
 * 只搬 SKILL.md。对方的补丁、入口脚本和运行时注册一律不执行。
 * 域先按名字和描述推断，推断不出就标 general，调用方必须让人确认。
 * 仓库已经有合法的 Cortex plugin.json 时不改写。
 */
export function adaptForeignPluginRepo(root: string, expectedId: string): ForeignImportReport {
	const skipped: string[] = [];
	const report: ForeignImportReport = { adapted: false, id: expectedId, skills: [], skipped };
	if (!ID_RE.test(expectedId)) {
		skipped.push("插件 id 不合法，不能生成清单");
		return report;
	}
	const existing = path.join(root, PLUGIN_MANIFEST_FILENAME);
	if (fs.existsSync(existing)) {
		skipped.push("仓库已有 plugin.json，不改写");
		return report;
	}
	for (const name of FOREIGN_RUNTIME_FILES) {
		if (fs.existsSync(path.join(root, name))) skipped.push(`${name} 未执行`);
	}
	for (const rel of ["lib/index.js", "index.js"]) {
		if (fs.existsSync(path.join(root, rel))) skipped.push(`${rel} 未执行。里面的工具注册不会生效`);
	}
	const pkgPath = path.join(root, "package.json");
	if (fs.existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { dsh?: unknown };
			if (pkg.dsh) skipped.push("package.json 的 dsh 补丁声明未执行");
		} catch {
			skipped.push("package.json 读不了，已跳过");
		}
	}

	const found = findSkillFiles(root);
	if (found.length === 0) {
		skipped.push("没有找到 SKILL.md，没有可搬的部分");
		return report;
	}
	const skills: ManifestSkillRef[] = [];
	for (const file of found) {
		const relDir = path.relative(root, path.dirname(file));
		const declared = readDeclaredSkillName(file);
		const description = readDeclaredSkillDescription(file);
		const domain = inferSkillDomain(declared || path.basename(path.dirname(file)), description);
		skills.push({ dir: relDir, domain });
		report.skills.push({ dir: relDir, domain, name: declared || path.basename(path.dirname(file)) });
	}
	const manifest: PluginManifest = { id: expectedId, skills };
	const tmp = path.join(root, `${PLUGIN_MANIFEST_FILENAME}.tmp-${process.pid}`);
	fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), "utf-8");
	fs.renameSync(tmp, existing);
	report.adapted = true;
	return report;
}

function findSkillFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, depth: number) => {
		if (depth > 4 || out.length >= 40) return;
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			if (ent.name === "node_modules" || ent.name === ".git" || ent.name.startsWith(".")) continue;
			const abs = path.join(dir, ent.name);
			if (ent.isDirectory()) walk(abs, depth + 1);
			else if (ent.isFile() && ent.name === "SKILL.md") out.push(abs);
		}
	};
	walk(root, 0);
	return out.sort();
}

function readDeclaredSkillDescription(skillMd: string): string {
	try {
		const head = fs.readFileSync(skillMd, "utf-8").replace(/^\uFEFF/, "").slice(0, 1024);
		const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
		const m = fm && /^\s*description\s*:\s*(.+)$/m.exec(fm[1]);
		return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
	} catch {
		return "";
	}
}

export function setPluginHooksEnabled(
	pluginsRootDir: string,
	id: string,
	enabled: boolean,
): { ok: true; enabled: boolean; declared: number } | { ok: false; error: string } {
	if (!ID_RE.test(id)) return { ok: false, error: "插件 id 不合法" };
	const root = path.join(pluginsRootDir, id);
	const file = path.join(root, PLUGIN_MANIFEST_FILENAME);
	if (!fs.existsSync(file)) return { ok: false, error: "插件不存在，或还没安装" };
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
	} catch (e) {
		return { ok: false, error: `manifest 解析失败：${(e as Error).message}` };
	}
	const hooks = raw.hooks;
	if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
		return { ok: false, error: "这个插件没有声明钩子，没有可开的开关" };
	}
	const on = (hooks as { on?: unknown }).on;
	const declared = Array.isArray(on) ? on.length : 0;
	if (declared === 0) return { ok: false, error: "这个插件没有声明钩子，没有可开的开关" };
	const next = { ...(hooks as Record<string, unknown>), enabled: enabled === true };
	raw.hooks = next;
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf-8");
	fs.renameSync(tmp, file);
	return { ok: true, enabled: enabled === true, declared };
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
