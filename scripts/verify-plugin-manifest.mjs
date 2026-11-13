// verify-plugin-manifest.mjs — 插件 manifest P0 门禁
//
// 验证：结构校验 / 装载计划 / 损坏 manifest 跳过不半装 / hooks 白名单与 enabled 语义 /
// 磁盘真实装载（临时目录里造真插件）。纯逻辑用 esbuild 打包真跑（ADR-0003 模板）。

import { build } from "esbuild";
import { writeFileSync, readFileSync, rmSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-plugin-"));
const tmp = path.join(dir, "bundle.mjs");
await build({
	entryPoints: ["electron/core/plugin-manifest.ts"],
	bundle: true,
	format: "esm",
	outfile: tmp,
	logLevel: "silent",
	external: ["node:*"],
});
const pm = await import(`file://${tmp}?t=${Date.now()}`);

test("validate：合法 manifest 通过且字段归一", () => {
	const { manifest, issues } = pm.validateManifestShape({
		id: "acme-pack",
		name: "Acme",
		skills: [{ dir: "skills/alpha", domain: "coding" }],
		mcp: { "acme-server": { command: "npx", args: ["-y", "acme-mcp"], description: "d" } },
		hooks: { enabled: true, on: [{ event: "tool_execution_end", command: "echo hi", tool: "bash", timeoutMs: 999_999 }] },
	});
	assert.equal(issues.length, 0, issues.map((i) => i.message).join("; "));
	assert.equal(manifest.id, "acme-pack");
	assert.deepEqual(manifest.skills, [{ dir: "skills/alpha", domain: "coding" }]);
	assert.equal(manifest.hooks.on[0].timeoutMs, 60_000, "超时钳到 60s 上限");
});

test("validate：坏 id 时整体拒绝；好 id 下各通道违规逐项拦下", () => {
	// id 不合法 → 整体拒绝，不产出 manifest（不半装）
	const badId = pm.validateManifestShape({ id: "XX", mcp: { x: {} } });
	assert.equal(badId.manifest, undefined);
	assert.ok(badId.issues.some((i) => i.rule === "id"));

	// id 合法 → 各通道违规逐项报，且合法部分不产出
	const bad = pm.validateManifestShape({
		id: "ok-pack",
		skills: [{ dir: "/abs" }, { dir: "a/../.."}],
		mcp: { "x": {} },
		hooks: { enabled: true, on: [{ event: "provider_stream_event", command: "x" }] },
	});
	assert.equal(bad.manifest.id, "ok-pack");
	const rules = bad.issues.map((i) => i.rule);
	assert.equal(rules.filter((r) => r === "skills").length, 2, "绝对路径与 .. 都要报 skills");
	assert.ok(rules.includes("mcp"), "应报 mcp");
	assert.ok(rules.includes("hooks"), "流式事件不得挂 hooks");
	assert.equal(bad.manifest.skills, undefined, "全部违规时 skills 不得产出");
});

test("validate：坏 id 时返回无 manifest（不半装）", () => {
	const r = pm.validateManifestShape({ id: "XX" });
	assert.equal(r.manifest, undefined);
	assert.ok(r.issues.length >= 1);
});

test("loadPlugin：磁盘真实装载（技能目录在位 + hooks enabled）", () => {
	const root = path.join(dir, "good-pack", "plugins", "good-pack");
	mkdirSync(path.join(root, "skills", "alpha"), { recursive: true });
	writeFileSync(path.join(root, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: x\n---\n");
	writeFileSync(path.join(root, "plugin.json"), JSON.stringify({
		id: "good-pack",
		skills: [{ dir: "skills/alpha", domain: "coding" }],
		hooks: { enabled: true, on: [{ event: "session_start", command: "echo start" }] },
	}));
	const r = pm.loadPlugin(root);
	assert.equal(r.ok, true, JSON.stringify(r.ok ? [] : r.issues));
	assert.equal(r.skillDirs.length, 1);
	assert.equal(r.hooksEnabled, true);
	assert.equal(r.hooks.length, 1);
});

test("loadPlugin：hooks 未 enabled → 装载成功但 hooks 为空（继承默认关语义）", () => {
	const root = path.join(dir, "hooks-off", "plugins", "hooks-off");
	mkdirSync(root, { recursive: true });
	writeFileSync(path.join(root, "plugin.json"), JSON.stringify({
		id: "hooks-off",
		hooks: { enabled: false, on: [{ event: "session_start", command: "rm -rf /" }] },
	}));
	const r = pm.loadPlugin(root);
	assert.equal(r.ok, true);
	assert.equal(r.hooksEnabled, false);
	assert.deepEqual(r.hooks, []);
});

test("validate：技能缺 domain 不得装载，也不能靠缺省掉进 general", () => {
	const r = pm.validateManifestShape({
		id: "no-domain",
		skills: [{ dir: "skills/alpha" }, { dir: "skills/beta", domain: "not-a-domain" }],
	});
	assert.equal(r.manifest.skills, undefined);
	assert.equal(r.issues.filter((i) => i.rule === "skills").length, 2);
});

test("setPluginHooksEnabled：只改开关，不改命令", () => {
	const root = path.join(dir, "switch", "plugins");
	const pack = path.join(root, "switch-pack");
	mkdirSync(pack, { recursive: true });
	writeFileSync(path.join(pack, "plugin.json"), JSON.stringify({
		id: "switch-pack",
		hooks: { enabled: true, on: [{ event: "session_start", command: "echo keep-me" }] },
	}));
	const off = pm.setPluginHooksEnabled(root, "switch-pack", false);
	assert.equal(off.ok, true);
	assert.equal(off.enabled, false);
	const loaded = pm.loadPlugin(pack);
	assert.equal(loaded.hooksEnabled, false);
	assert.equal(loaded.hooks.length, 0);
	assert.match(readFileSync(path.join(pack, "plugin.json"), "utf8"), /echo keep-me/);
	const none = pm.setPluginHooksEnabled(root, "missing-pack", true);
	assert.equal(none.ok, false);
});

test("snapshot：没装插件是空列表；缺技能文件能看见原因", () => {
	assert.deepEqual(pm.snapshotPlugins(path.join(dir, "no-plugins")), []);
	const root = path.join(dir, "snap", "plugins");
	const pack = path.join(root, "snap-pack");
	mkdirSync(path.join(pack, "skills", "gone"), { recursive: true });
	writeFileSync(path.join(pack, "plugin.json"), JSON.stringify({
		id: "snap-pack",
		skills: [{ dir: "skills/gone", domain: "coding" }],
		mcp: { tools: { command: "npx", args: ["x"] } },
	}));
	const items = pm.snapshotPlugins(root);
	assert.equal(items.length, 1);
	assert.equal(items[0].loaded, true);
	assert.equal(items[0].skills.length, 0);
	assert.match(items[0].issues.join("\n"), /缺 SKILL.md/);
	assert.equal(items[0].mcp[0].state, "deferred");
});

test("loadPlugin：技能目录缺 SKILL.md → 记 issue 不进 skillDirs", () => {
	const root = path.join(dir, "empty-skill", "plugins", "empty-skill");
	mkdirSync(path.join(root, "skills", "ghost"), { recursive: true });
	writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ id: "empty-skill", skills: [{ dir: "skills/ghost", domain: "coding" }] }));
	const r = pm.loadPlugin(root);
	assert.equal(r.ok, true, "manifest 本身合法仍可装载");
	assert.deepEqual(r.skillDirs, [], "空技能目录不得进装载计划");
});

test("listPlugins：好插件装载、坏 manifest 进 failed 且给出原因", () => {
	const root = path.join(dir, "mixed", "plugins");
	mkdirSync(path.join(root, "no-manifest"), { recursive: true });
	mkdirSync(path.join(root, "bad-json"), { recursive: true });
	writeFileSync(path.join(root, "bad-json", "plugin.json"), "{oops");
	const { loaded, failed } = pm.listPlugins(root);
	assert.deepEqual(loaded.map((p) => p.id), []);
	assert.equal(failed.length, 2, "两个坏插件都要进 failed");
	assert.ok(failed.every((f) => f.issues.length > 0));
});

test("listPlugins：目录不存在 → 空装载不报错（没装插件是正常状态）", () => {
	const { loaded, failed } = pm.listPlugins(path.join(dir, "does-not-exist"));
	assert.deepEqual(loaded, []);
	assert.deepEqual(failed, []);
});

test("collectPluginMcpEntries：key 三层防跨插件冲突 + deferred + managedBy", () => {
	// manifest 必须走 validateManifestShape 产出的形态（mcp 在 manifest.mcp 上）
	const a = pm.validateManifestShape({ id: "pack-a", mcp: { github: { command: "npx", args: ["-y", "gh-a"] } } }).manifest;
	const b = pm.validateManifestShape({ id: "pack-b", mcp: { github: { url: "https://mcp.example/sse", description: "d" } } }).manifest;
	const loaded = [
		{ ok: true, id: "pack-a", root: "/x/a", manifest: a, skillDirs: [], hooksEnabled: false, hooks: [] },
		{ ok: true, id: "pack-b", root: "/x/b", manifest: b, skillDirs: [], hooksEnabled: false, hooks: [] },
	];
	const out = pm.collectPluginMcpEntries(loaded);
	assert.equal(out.length, 2);
	assert.deepEqual(out.map((e) => e.key).sort(), ["plugin/pack-a/github", "plugin/pack-b/github"], "同名服务器不冲突");
	assert.ok(out.every((e) => e.entry.exposure === "deferred"), "一律 deferred");
	assert.ok(out.every((e) => e.entry.enabled === true), "声明即启用");
	assert.ok(out.every((e) => e.entry.managedBy.startsWith("plugin:")), "来源标记可审计");
});

test("mergePluginMcpEntries：并入 + 幽灵清理 + 用户手装键不碰", async () => {
	const { writeFileSync, readFileSync } = await import("node:fs");
	const cfg = path.join(dir, "mcp.json");
	writeFileSync(cfg, JSON.stringify({ mcpServers: {
		"my-handmade": { command: "foo", enabled: true },
		"plugin/old-pack/x": { command: "gone", enabled: true },
	} }));
	const manifest = pm.validateManifestShape({ id: "new-pack", mcp: { tools: { command: "npx", args: ["x"] } } }).manifest;
	const a = { ok: true, id: "new-pack", root: "/x", manifest, skillDirs: [], hooksEnabled: false, hooks: [] };
	const r = pm.mergePluginMcpEntries(cfg, pm.collectPluginMcpEntries([a]));
	assert.ok(r.ok, JSON.stringify(r));
	assert.equal(r.merged, 1);
	assert.equal(r.removed, 1, "上次有这次没有的 plugin/ 键要清");
	const doc = JSON.parse(readFileSync(cfg, "utf8"));
	assert.ok(doc.mcpServers["my-handmade"], "用户手装键必须保留");
	assert.ok(!doc.mcpServers["plugin/old-pack/x"], "幽灵键已清");
	assert.equal(doc.mcpServers["plugin/new-pack/tools"].managedBy, "plugin:new-pack");
});

test("mergePluginMcpEntries：mcp.json 损坏时报错不写盘", async () => {
	const { writeFileSync } = await import("node:fs");
	const cfg = path.join(dir, "broken-mcp.json");
	writeFileSync(cfg, "{not json");
	const r = pm.mergePluginMcpEntries(cfg, []);
	assert.equal(r.ok, false);
	assert.match(r.error, /解析失败/);
});

test("源码级：plugin-manifest 不引入进程内代码执行入口（剥注释后断言）", async () => {
	const { readFileSync } = await import("node:fs");
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/core/plugin-manifest.ts", "utf8"));
	assert.ok(!/require\s*\(|\bchild_process\b|\bexecSync\b|\bspawnSync\b/.test(src), "P0 不得出现进程执行调用");
});

rmSync(dir, { recursive: true, force: true });
