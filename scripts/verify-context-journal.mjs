// verify-context-journal.mjs — 注入 journal 门禁（"模型可见即已记录"Cortex 形态）
//
// 验证：appendInjectionEntry 真实落盘（块哈希可对账源头内容）/ readJournal
// 读回 / 空注入不写行 / 失败 fail-open / proof-export 附 journal 摘要 /
// 源码级接线断言（before_agent_start 的六块全部进 journal）。

import { build } from "esbuild";
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-cj-"));

const cjTmp = path.join(dir, "cj.mjs");
await build({
	entryPoints: ["electron/core/context-journal.ts"],
	bundle: true, format: "esm", outfile: cjTmp, logLevel: "silent", external: ["node:*", "electron"],
});
const cj = await import(`file://${cjTmp}?t=${Date.now()}`);

const peTmp = path.join(dir, "pe.mjs");
await build({
	entryPoints: ["electron/plugins/enterprise/proof-export.ts"],
	bundle: true, format: "esm", outfile: peTmp, logLevel: "silent", external: ["node:*"],
});
const pe = await import(`file://${peTmp}?t=${Date.now()}`);

test("append+read：落盘真实 JSONL，块哈希可对账源头内容", () => {
	const ws = path.join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	const memoryContent = "- 项目用 Vite 构建渲染层\n- 主进程由 tsc 编译";
	cj.appendInjectionEntry(ws, 3, "conv-1", [
		{ name: cj.JOURNAL_BLOCK_NAMES.memory, content: memoryContent },
		{ name: cj.JOURNAL_BLOCK_NAMES.userProfile, content: "- 用户偏好中文回复" },
	]);
	const entries = cj.readJournal(ws);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].turn, 3);
	assert.equal(entries[0].conversationId, "conv-1");
	assert.equal(entries[0].blocks.length, 2);
	// 哈希对账：journal 里的 hash === 重算源头内容的 hash
	const memBlock = entries[0].blocks.find((b) => b.name === "long-term-memory");
	assert.equal(memBlock.hash, cj.blockHash(memoryContent), "哈希可对账源头");
	assert.ok(existsSync(path.join(ws, ".cerebro", "journal.jsonl")));
});

test("空注入（全部空串）不写行", () => {
	const ws = path.join(dir, "ws-empty");
	mkdirSync(ws, { recursive: true });
	cj.appendInjectionEntry(ws, 1, "conv-x", [
		{ name: "memory", content: "" },
		{ name: "profile", content: "  " },
	]);
	assert.equal(cj.readJournal(ws).length, 0);
});

test("写失败 fail-open：会话目录不存在时不抛错", () => {
	// dir/not-a-dir 是文件，往它下面 mkdir 必失败
	const filePath = path.join(dir, "blocked");
	writeFileSync(filePath, "x");
	assert.doesNotThrow(() => cj.appendInjectionEntry(filePath, 1, "c", [{ name: "m", content: "x" }]));
});

test("proof-export：journal 存在时附摘要 JSON，老会话跳过不失败", () => {
	const ws = path.join(dir, "ws-proof");
	mkdirSync(ws, { recursive: true });
	cj.appendInjectionEntry(ws, 1, "conv-pf", [{ name: "memory", content: "- 有注入" }]);
	const outDir = path.join(dir, "proof-out");
	const r = pe.compileProofReport({ tenantId: "t", conversationId: "conv-pf", workspace: ws, outDir });
	assert.ok(r.ok, JSON.stringify(r));
	assert.ok(r.journalPath, "journal 摘要随报告产出");
	const jf = JSON.parse(readFileSync(r.journalPath, "utf8"));
	assert.equal(jf.entries.length, 1);

	// 老会话（无 journal）→ 不产出也不失败
	const wsOld = path.join(dir, "ws-old");
	mkdirSync(wsOld, { recursive: true });
	const r2 = pe.compileProofReport({ tenantId: "t", conversationId: "conv-old", workspace: wsOld, outDir });
	assert.ok(r2.ok);
	assert.equal(r2.journalPath, undefined);
});

test("源码级：before_agent_start 六块全部进 journal（剥注释断言）", () => {
	const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
	const src = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
	for (const name of ["agentProfile", "userProfile", "memory", "capability", "catalog", "outcome"]) {
		assert.ok(src.includes(`JOURNAL_BLOCK_NAMES.${name}`), `块 ${name} 应进 journal`);
	}
	assert.ok(src.includes("appendInjectionEntry("), "journal 调用存在");
});

rmSync(dir, { recursive: true, force: true });
