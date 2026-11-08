// verify-result-spill.mjs — 工具结果 spill 门禁（借鉴点：DSH spill-policy）
//
// 验证：estimateTokens 粗算 / shouldSpill 裁决矩阵（阈值/排除工具/空结果）/
// spillToSession 真实落盘+引用块+失败保留原文 / renderSpillRef 截断标注 /
// 源码级接线断言（tool_result handler 消费了 spill 且 bash 排除）。

import { build } from "esbuild";
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-spill-"));
const tmp = path.join(dir, "bundle.mjs");
await build({
	entryPoints: ["electron/core/result-spill.ts"],
	bundle: true, format: "esm", outfile: tmp, logLevel: "silent", external: ["node:*"],
});
const rs = await import(`file://${tmp}?t=${Date.now()}`);

test("estimateTokens：CJK 与 ASCII 分开估", () => {
	assert.equal(rs.estimateTokens(""), 0);
	assert.ok(rs.estimateTokens("a".repeat(400)) >= 100, "400 ASCII ≈ 100 tokens");
	assert.ok(rs.estimateTokens("中".repeat(100)) >= 160, "100 CJK ≈ 160 tokens");
});

test("shouldSpill：超阈值才 spill；bash/read 排除；空结果排除", () => {
	const big = "x".repeat(40000); // ~10k tokens
	const d = rs.shouldSpill({ toolName: "fetch", text: big });
	assert.equal(d.spill, true, "fetch 大结果应 spill");

	const small = rs.shouldSpill({ toolName: "fetch", text: "hello" });
	assert.equal(small.spill, false);
	assert.equal(small.reason, "below-threshold");

	assert.equal(rs.shouldSpill({ toolName: "bash", text: big }).spill, false, "bash 已有 full_output_path");
	assert.equal(rs.shouldSpill({ toolName: "read", text: big }).spill, false, "read 结果本该短");
	assert.equal(rs.shouldSpill({ toolName: "fetch", text: "  " }).reason, "empty");
});

test("spillToSession：真实落盘 + 引用块含路径与预览", () => {
	const sessionDir = path.join(dir, "session");
	mkdirSync(sessionDir, { recursive: true });
	const big = JSON.stringify({ data: "y".repeat(60000) });
	const r = rs.spillToSession(sessionDir, "call-1/2", "fetch", '{"url":"https://x"}', big);
	assert.ok(r, "应成功");
	assert.ok(existsSync(r.ref.filePath), "文件真实存在");
	const onDisk = readFileSync(r.ref.filePath, "utf-8");
	assert.equal(onDisk, big, "全文落盘（不是预览）");
	assert.ok(r.refText.includes(r.ref.filePath), "引用块含路径");
	assert.ok(r.refText.includes("read 工具"), "含取回指引");
	assert.ok(r.refText.includes("已截断"), "预览截断有标注");
	assert.ok(r.refText.length < big.length / 10, "引用块远小于原文");
});

test("spillToSession：空文本/写失败 → null（调用方保留原文）", () => {
	assert.equal(rs.spillToSession(path.join(dir, "s2"), "c", "fetch", "", "  "), null);
	// 会话目录是一个文件路径 → mkdir 必失败 → null
	const filePath = path.join(dir, "not-a-dir");
	writeFileSync(filePath, "x");
	assert.equal(rs.spillToSession(filePath, "c", "fetch", "", "big text"), null, "写失败返回 null");
});

test("源码级：tool_result handler 已接线且 bash 不参与（剥注释断言）", () => {
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
	assert.ok(src.includes('pi.on("tool_result"'), "handler 已挂");
	assert.ok(src.includes("shouldSpill({ toolName, text })"), "消费裁决函数");
	assert.ok(src.includes("spillToSession(ws, callId, toolName"), "消费落盘函数");
	assert.ok(src.includes("保留原文"), "存储失败保留原文语义在场");
});

rmSync(dir, { recursive: true, force: true });
