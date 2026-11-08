// verify-context-reference.mjs — 结构化上下文引用门禁（借鉴点：DSH file-reference）
//
// 验证：extractMentions（引号/空格/词首判定/邮箱不误判）/ resolveMentions
// （真实文件存在性+卷根回落+suggestion）/ renderReferenceBlock（绝不附带
// 内容+不存在时引导确认）/ applyContextReferences 零开销早退 / 接线断言。

import { build } from "esbuild";
import { rmSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-cr-"));
const tmp = path.join(dir, "bundle.mjs");
await build({
	entryPoints: ["electron/core/context-reference.ts"],
	bundle: true, format: "esm", outfile: tmp, logLevel: "silent", external: ["node:*"],
});
const cr = await import(`file://${tmp}?t=${Date.now()}`);

test("extractMentions：带引号空格路径 + 普通路径 + 中文标点前", () => {
	const t1 = `看一下 @"src/a b.ts" 和 @src/app.ts 再说`;
	const m1 = cr.extractMentions(t1);
	assert.equal(m1.length, 2);
	assert.equal(m1[0].relPath, "src/a b.ts");
	assert.equal(m1[1].relPath, "src/app.ts");

	// 中文动词紧贴 @ 的形态（中文用户常态输入）；路径终止于空白/全角标点，
	// CJK 汉字算路径字符（路径可含中文）——这里断言前缀命中即可
	const m2 = cr.extractMentions("对比@src/新文件.md与旧版");
	assert.equal(m2.length, 1);
	assert.ok(m2[0].relPath.startsWith("src/新文件.md"));
});

test("extractMentions：邮箱/装饰符不误判", () => {
	assert.deepEqual(cr.extractMentions("联系 user@host.com"), [], "邮箱不是引用");
	assert.deepEqual(cr.extractMentions("图标 icon@2x.png 要放大"), [], "词中 @ 不是引用");
});

test("resolveMentions：存在性+mtime+目录性+卷根回落+suggestion", () => {
	const ws = path.join(dir, "ws");
	mkdirSync(path.join(ws, "src"), { recursive: true });
	writeFileSync(path.join(ws, "src", "app.ts"), "x");
	writeFileSync(path.join(ws, "src", "app.tsx"), "x");
	const vol = path.join(dir, "vol");
	mkdirSync(path.join(vol, "shared"), { recursive: true });
	writeFileSync(path.join(vol, "shared", "notes.md"), "x");

	const [r1, r2, r3] = cr.resolveMentions(
		[
			{ raw: "@src/app.ts", relPath: "src/app.ts", index: 0 },
			{ raw: "@src/missing.ts", relPath: "src/missing.ts", index: 0 },
			{ raw: "@shared/notes.md", relPath: "shared/notes.md", index: 0 },
		],
		ws,
		vol,
	);
	assert.equal(r1.exists, true);
	assert.ok(r1.absolutePath.startsWith(ws));
	assert.ok(r1.modifiedAt, "有 mtime");
	assert.equal(r1.isDir, false);
	assert.equal(r2.exists, false);
	assert.ok(r2.suggestion?.endsWith("app.ts"), "拼写错误给同扩展名相近文件提示");
	assert.equal(r3.exists, true, "卷根回落命中（跨会话引用）");
	assert.ok(r3.absolutePath.startsWith(vol));
});

test("renderReferenceBlock：绝不附带内容 + 不存在引导确认", () => {
	const ws = path.join(dir, "ws2");
	mkdirSync(ws, { recursive: true });
	writeFileSync(path.join(ws, "secret.txt"), "TOP-SECRET-CONTENT");
	const [r] = cr.resolveMentions([{ raw: "@secret.txt", relPath: "secret.txt", index: 0 }], ws);
	const block = cr.renderReferenceBlock([r]);
	assert.ok(block.includes("<context-references>"));
	assert.ok(block.includes("已确认存在"));
	assert.ok(!block.includes("TOP-SECRET-CONTENT"), "引用块绝不附带文件内容");
	const [miss] = cr.resolveMentions([{ raw: "@nope.ts", relPath: "nope.ts", index: 0 }], ws);
	const b2 = cr.renderReferenceBlock([miss]);
	assert.ok(b2.includes("不要猜测内容"), "不存在时引导确认而非编造");
});

test("applyContextReferences：无 mention 零改动（零开销早退）", () => {
	const r = cr.applyContextReferences("普通消息，没有引用", path.join(dir, "ws3"));
	assert.equal(r.prompt, "普通消息，没有引用");
	assert.deepEqual(r.resolved, []);
});

test("源码级：main.ts 已接线（剥注释后断言）", () => {
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/main.ts", "utf8"));
	assert.ok(src.includes("applyContextReferences(outgoing"), "pi:prompt 出口已接");
	assert.ok(src.includes("fail-open"), "解析失败原文直通");
});

rmSync(dir, { recursive: true, force: true });
