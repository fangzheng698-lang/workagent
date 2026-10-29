/**
 * OpenCode 借鉴项门禁。
 *
 * 只锁四件不依赖模型输出的事实：
 *   · 编辑诊断只回本轮改过的文件
 *   · 同一调用连续失败三次才停
 *   · 文件在那次改动后又变了，就不能撤销
 *   · 非百智端点能写成 Pi 可加载的 provider，且不接受非 HTTP 地址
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

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-borrow-"));
function bundle(entry, name) {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry),
    "--format=esm",
    "--platform=node",
    "--bundle",
    `--outfile=${out}`,
  ], { stdio: "pipe" });
  return import(pathToFileURL(out).href);
}

const feedback = await bundle("electron/cerebro/edit-feedback.ts", "edit.mjs");
const repeat = await bundle("electron/cerebro/repeat-guard.ts", "repeat.mjs");
const provider = await bundle("electron/cerebro/custom-provider.ts", "provider.mjs");

check("诊断只回改过的文件", () => {
  const note = feedback.diagnosticsForEdits(
    [{ file: "a.ts", diff: "x" }],
    [
      { file: "a.ts", line: 3, message: "缺分号" },
      { file: "old.ts", line: 9, message: "旧错误" },
    ],
  );
  assert.match(note, /a\.ts:3 缺分号/);
  assert.doesNotMatch(note, /old\.ts/);
  assert.equal(feedback.diagnosticsForEdits([{ file: "a.ts", diff: "x" }], []), "");
});

check("没有 diff 的结果不能当编辑目标", () => {
  assert.equal(feedback.editTarget("write", { path: "a.ts" }, { content: "ok" }), null);
  assert.deepEqual(
    feedback.editTarget("edit", { path: "a.ts" }, { details: { diff: "+1" } }),
    { file: "a.ts", diff: "+1" },
  );
});

check("文件后来又变了就不能撤销", () => {
  const entries = [{ file: "a.ts", before: "old", after: "new" }];
  assert.equal(feedback.planUndo(entries, new Map([["a.ts", "new"]])).ok, true);
  const drifted = feedback.planUndo(entries, new Map([["a.ts", "newer"]]));
  assert.equal(drifted.ok, false);
  assert.match(drifted.error, /后又变了/);
  assert.equal(feedback.planUndo([], new Map()).ok, false);
});

check("同样参数连续失败三次才停", () => {
  const call = (failed) => ({ tool: "bash", args: "npm test", failed });
  assert.equal(repeat.repeatFailure([call(true), call(true)]).stop, false);
  const stopped = repeat.repeatFailure([call(true), call(true), call(true)]);
  assert.equal(stopped.stop, true);
  assert.equal(stopped.count, 3);
  assert.equal(repeat.repeatFailure([call(true), call(true), call(false), call(true)]).stop, false);
  assert.equal(repeat.repeatFailure([call(true), { tool: "bash", args: "npm run", failed: true }]).count, 1);
});

check("任意 OpenAI 兼容端点写成 provider", () => {
  const file = provider.customProviderFile({
    baseUrl: "https://example.test/v1/",
    apiKey: "sk-test",
    model: "any-model",
    providerId: "custom",
  });
  assert.equal(file.providers.custom.baseUrl, "https://example.test/v1");
  assert.equal(file.providers.custom.api, "openai-completions");
  assert.equal(file.providers.custom.compat.supportsDeveloperRole, false);
  assert.equal(file.providers.custom.models[0].id, "any-model");
  assert.equal(provider.customProviderFile({
    baseUrl: "file:///tmp/models",
    apiKey: "sk-test",
    model: "any-model",
    providerId: "custom",
  }), null);
});

const runtime = fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf-8");
check("运行时在执行前拦住重复失败", () => {
  assert.match(runtime, /repeatStopKey === repeatKey/);
  assert.match(runtime, /不要再用相同参数重试/);
});

check("撤销写回的是改动前内容", () => {
  assert.match(runtime, /preEditContent\.set\(callId/);
  assert.match(runtime, /before: prior\.before, after/);
  assert.match(runtime, /fs\.writeFileSync\(entry\.file, entry\.before/);
});

check("非百智供应商走运行时生成文件", () => {
  assert.match(runtime, /providerId === "baizhi"/);
  assert.match(runtime, /this\.writeCustomProvider\(\)/);
  assert.match(runtime, /custom-models\.json/);
});

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\nOpenCode 借鉴门禁通过");
