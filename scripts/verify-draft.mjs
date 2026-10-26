/**
 * 草稿持久化门禁（2.2 草稿持久化对应的纯逻辑）。
 *
 * `src/draft.ts` 已按会话把未发送文字存到 localStorage，但此前**无门禁守护**。
 * 草稿是"用户已打好的东西"，一旦写坏（如空串残留、超长撑爆、失败时误清）
 * 是最恼人的缺陷。本脚本注入内存版 localStorage shim 后真跑一遍，锁死行为。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

/* ── 内存版 localStorage shim：在 import 模块前装好，模块里的全局引用即命中它 ── */
class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  get length() { return this.m.size; }
  key(i) { return Array.from(this.m.keys())[i] ?? null; }
  clear() { this.m.clear(); }
}
globalThis.localStorage = new MemStorage();

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-draft-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const d = await import(pathToFileURL(build("src/draft.ts", "draft.mjs")).href);
const {
  MAX_DRAFT_CHARS, loadDraft, saveDraft, loadDraftFiles, saveDraftFiles,
  shouldClearDraft, restoreAfterFailure, isRestorableDraft, draftConversationIds,
} = d;

/* ══════════════ ① 常量与容错 ══════════════ */

check("★ MAX_DRAFT_CHARS 为 20000（防误粘贴撑爆 localStorage）", () => {
  assert.equal(MAX_DRAFT_CHARS, 20000);
});

check("loadDraft 缺失键返回空串（不抛）", () => {
  assert.equal(loadDraft("nonexistent-conv"), "");
});

/* ══════════════ ② 文本草稿读写 + 空即删 ══════════════ */

check("saveDraft 非空 → loadDraft 读回", () => {
  saveDraft("c1", "半截话");
  assert.equal(loadDraft("c1"), "半截话");
});

check("saveDraft 空串 → 删键（loadDraft 回落空）", () => {
  saveDraft("c1", "半截话");
  saveDraft("c1", "");
  assert.equal(loadDraft("c1"), "", "空内容不应留空键");
});

check("saveDraft 超过上限被截断到 20000", () => {
  const big = "x".repeat(MAX_DRAFT_CHARS + 500);
  saveDraft("c2", big);
  assert.equal(loadDraft("c2").length, MAX_DRAFT_CHARS);
});

check("草稿按会话分键，互不串门", () => {
  saveDraft("c1", "A 的草稿");
  saveDraft("c2", "B 的草稿");
  assert.equal(loadDraft("c1"), "A 的草稿");
  assert.equal(loadDraft("c2"), "B 的草稿");
});

/* ══════════════ ③ 附件草稿往返 ══════════════ */

check("saveDraftFiles / loadDraftFiles 往返", () => {
  saveDraftFiles("c3", ["/a.png", "/b.jpg"]);
  assert.deepEqual(loadDraftFiles("c3"), ["/a.png", "/b.jpg"]);
});

check("saveDraftFiles 空数组 → 删键", () => {
  saveDraftFiles("c3", ["/a.png"]);
  saveDraftFiles("c3", []);
  assert.deepEqual(loadDraftFiles("c3"), []);
});

/* ══════════════ ④ 何时清 / 失败时恢复 ══════════════ */

check("shouldClearDraft：仅 sent 清除，切会话/失败/打字都不清", () => {
  assert.equal(shouldClearDraft("sent"), true);
  assert.equal(shouldClearDraft("switched"), false);
  assert.equal(shouldClearDraft("failed"), false);
  assert.equal(shouldClearDraft("typing"), false);
});

check("restoreAfterFailure：用户已打新内容 → 不覆盖", () => {
  assert.equal(restoreAfterFailure("旧草稿", "用户刚写的"), "用户刚写的");
});

check("restoreAfterFailure：输入为空 → 还原失败文本", () => {
  assert.equal(restoreAfterFailure("失败的半截话", ""), "失败的半截话");
});

check("isRestorableDraft：纯空白不算可恢复", () => {
  assert.equal(isRestorableDraft("   "), false);
  assert.equal(isRestorableDraft("有内容"), true);
});

/* ══════════════ ⑤ 列出有草稿的会话 ══════════════ */

check("draftConversationIds 只列 cortex.draft: 前缀的键", () => {
  localStorage.clear();
  saveDraft("conv-X", "x");
  saveDraft("conv-Y", "y");
  const ids = draftConversationIds();
  assert.ok(ids.includes("conv-X"));
  assert.ok(ids.includes("conv-Y"));
});

console.log(`\n草稿门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
