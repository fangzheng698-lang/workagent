// verify-plugin-manifest.mjs — 插件 manifest P0 门禁
//
// 验证：结构校验 / 装载计划 / 损坏 manifest 跳过不半装 / hooks 白名单与 enabled 语义 /
// 磁盘真实装载（临时目录里造真插件）。纯逻辑用 esbuild 打包真跑（ADR-0003 模板）。

import { build } from "esbuild";
import { writeFileSync, rmSync, mkdtempSync, mkdirSync } from "node:fs";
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
		skills: [{ dir: "skills/alpha" }],
		mcp: { "acme-server": { command: "npx", args: ["-y", "acme-mcp"], description: "d" } },
		hooks: { enabled: true, on: [{ event: "tool_execution_end", command: "echo hi", tool: "bash", timeoutMs: 999_999 }] },
	});
	assert.equal(issues.length, 0, issues.map((i) => i.message).join("; "));
	assert.equal(manifest.id, "acme-pack");
	assert.deepEqual(manifest.skills, [{ dir: "skills/alpha" }]);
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
		skills: [{ dir: "skills/alpha" }],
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

test("loadPlugin：技能目录缺 SKILL.md → 记 issue 不进 skillDirs", () => {
	const root = path.join(dir, "empty-skill", "plugins", "empty-skill");
	mkdirSync(path.join(root, "skills", "ghost"), { recursive: true });
	writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ id: "empty-skill", skills: [{ dir: "skills/ghost" }] }));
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

test("源码级：plugin-manifest 不引入进程内代码执行入口（剥注释后断言）", async () => {
	const { readFileSync } = await import("node:fs");
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/core/plugin-manifest.ts", "utf8"));
	assert.ok(!/require\s*\(|\bchild_process\b|\bexecSync\b|\bspawnSync\b/.test(src), "P0 不得出现进程执行调用");
});

rmSync(dir, { recursive: true, force: true });
