// verify-profile.mjs — personal/enterprise 双 profile 门禁
//
// 验证三件事：
//   1. personal：无 tenantId 时 sessionWorkspace 落 local/_conversations/{conv}（开箱即用）
//   2. enterprise：有 tenantId 时行为不变（租户隔离 + fail-closed）
//   3. resolveProfile：环境/显式信号的优先级正确
// 纯逻辑模块用 esbuild 打包后真跑（ADR-0003 模板）。

import { build } from "esbuild";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = path.join(mkdtempSync(path.join(tmpdir(), "verify-profile-")), "bundle.mjs");
await build({
	entryPoints: ["electron/core/workspace.ts"],
	bundle: true,
	format: "esm",
	outfile: tmp,
	logLevel: "silent",
	external: ["node:*"],
});
const ws = await import(`file://${tmp}?t=${Date.now()}`);
const profTmp = tmp.replace("bundle.mjs", "profile.mjs");
await build({
	entryPoints: ["electron/core/profile.ts"],
	bundle: true,
	format: "esm",
	outfile: profTmp,
	logLevel: "silent",
	external: ["node:*"],
});
const prof = await import(`file://${profTmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });
rmSync(profTmp, { force: true });

test("personal：无租户 + 有会话 → local/_conversations/{conv}", () => {
	const out = ws.sessionWorkspace({ tenantId: "", conversationId: "conv-1" });
	assert.ok(out.includes(path.join("local", "_conversations", "conv-1")), `应落 local 隔离区，实得 ${out}`);
	assert.ok(!/tenant/i.test(path.basename(out)), "个人路径不应出现租户目录名");
});

test("personal：无租户无会话 → 空串（fail-closed 保留）", () => {
	assert.equal(ws.sessionWorkspace({ tenantId: "", conversationId: "" }), "");
});

test("enterprise：有租户 + 有会话 → {tenant}/_conversations/{conv}（原行为不变）", () => {
	const out = ws.sessionWorkspace({ tenantId: "tenant-x", conversationId: "conv-1" });
	assert.ok(out.includes(path.join("tenant-x", "_conversations", "conv-1")), `应落租户隔离区，实得 ${out}`);
});

test("enterprise：有租户无会话 → 租户根（原行为不变）", () => {
	const out = ws.sessionWorkspace({ tenantId: "tenant-x", conversationId: "" });
	assert.ok(out.endsWith("tenant-x"), `应落租户根，实得 ${out}`);
});

test("resolveProfile：默认 personal", () => {
	assert.equal(prof.resolveProfile({}), "personal");
});

test("resolveProfile：CEREBRO_TENANT_ID 在场 → enterprise", () => {
	assert.equal(prof.resolveProfile({ envTenantId: "tenant-x" }), "enterprise");
});

/**
 * ADR-0016 §2.6：个人账户标识绝不能翻转成 enterprise。
 *
 * 账户体系上线后，个人用户的落点标识就是 `local`（PERSONAL_TENANT）。
 * 若它仍被当作企业信号，personal 分支的兜底全部失效 —— 个人用户会撞回
 * 「需要 tenantId + conversationId」那堵墙，且报错是一句企业内部才有的词。
 * 这几条是回归护栏：将来谁改回「非空即 enterprise」，这里立刻红。
 */
test("★ resolveProfile：local 标识不翻转成 enterprise（个人账户）", () => {
	assert.equal(prof.resolveProfile({ envTenantId: prof.PERSONAL_TENANT }), "personal");
	assert.equal(prof.resolveProfile({ envTenantId: "  local  " }), "personal", "前后空白不应绕过判据");
});

test("★ resolveProfile：显式 personal 优先于任何租户信号", () => {
	assert.equal(prof.resolveProfile({ explicit: "personal", envTenantId: "tenant-x" }), "personal");
});

test("resolveProfile：显式 > 环境 > 默认", () => {
	assert.equal(prof.resolveProfile({ explicit: "personal", envProfile: "enterprise" }), "personal");
	assert.equal(prof.resolveProfile({ explicit: "enterprise", envProfile: "personal" }), "enterprise");
	assert.equal(prof.resolveProfile({ envProfile: "enterprise" }), "enterprise");
});

test("源码级：main.ts 默认身份不再硬编码 tenant-east-gov（先剥注释防误报）", async () => {
	const { readFileSync } = await import("node:fs");
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/main.ts", "utf8"));
	assert.ok(!src.includes("tenant-east-gov"), "main.ts 代码中不应再硬编码 tenant-east-gov");
	assert.ok(src.includes('process.env.CEREBRO_TENANT_ID || ""'), "默认身份应为空串（personal）");
});
