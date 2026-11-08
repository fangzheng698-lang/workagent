// verify-bash-timeout.mjs — bash 超时策略门禁（借鉴点：DSH timeout-policy 收尾）
//
// 验证：resolveBashTimeoutSec 的裁决矩阵（默认/自报/钳制/配置上限不被模型突破）+
// toolTimeoutNotice 结构化文本 + sandboxed-bash 源码级接线断言（剥注释防误报）。

import { build } from "esbuild";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-bt-"));
const tmp = path.join(dir, "bundle.mjs");
await build({
	entryPoints: ["electron/core/bash-timeout.ts"],
	bundle: true,
	format: "esm",
	outfile: tmp,
	logLevel: "silent",
	external: ["node:*"],
});
const bt = await import(`file://${tmp}?t=${Date.now()}`);

test("未自报 → 默认 120s", () => {
	assert.equal(bt.resolveBashTimeoutSec(undefined, undefined), 120);
	assert.equal(bt.resolveBashTimeoutSec(null, 999), 120);
});

test("模型自报生效，但钳到 [1, 3600]", () => {
	assert.equal(bt.resolveBashTimeoutSec(30, undefined), 30);
	assert.equal(bt.resolveBashTimeoutSec(3600, 99999), 3600);
	assert.equal(bt.resolveBashTimeoutSec(86400, 99999), 3600, "报一天被硬顶回 1h");
	assert.equal(bt.resolveBashTimeoutSec(0.5, undefined), 1, "下限 1s");
});

test("配置上限不被模型突破（治理参数）", () => {
	assert.equal(bt.resolveBashTimeoutSec(600, 120), 120, "模型报 600s 但配置只许 120s");
	assert.equal(bt.resolveBashTimeoutSec(60, 30), 30, "配置更紧时听配置");
});

test("非法自报（NaN/负数/0）落默认，不抛错", () => {
	assert.equal(bt.resolveBashTimeoutSec(NaN, undefined), 120);
	assert.equal(bt.resolveBashTimeoutSec(-5, undefined), 120);
	assert.equal(bt.resolveBashTimeoutSec(0, undefined), 120);
});

test("配置上限比默认更紧时，未自报也听配置", () => {
	assert.equal(bt.resolveBashTimeoutSec(undefined, 30), 30);
});

test("toolTimeoutNotice：结构化可路由（含 TOOL_TIMEOUT code 与处理选项）", () => {
	const n = bt.toolTimeoutNotice(120, "config");
	assert.ok(n.includes("[TOOL_TIMEOUT]"), "机器可路由的 code");
	assert.ok(n.includes("120s"), "知道跑了多久");
	assert.ok(n.includes("拆小任务"), "给处理选项");
	const m = bt.toolTimeoutNotice(600, "model");
	assert.ok(m.includes("模型自报 600s"), "来源可区分");
});

test("源码级：sandboxed-bash 已接线（剥注释后断言）", () => {
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/core/sandboxed-bash.ts", "utf8"));
	assert.ok(src.includes("resolveBashTimeoutSec("), "exec 里应调用裁决函数");
	assert.ok(src.includes("toolTimeoutNotice("), "超时应追加结构化提示");
	assert.ok(src.includes("options.timeout"), "应消费模型自报参数（此前被丢弃）");
});

rmSync(dir, { recursive: true, force: true });
