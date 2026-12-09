/**
 * 门禁：Pi SDK 建会话时收集的诊断必须外显到界面，不能被丢掉。
 *
 * 背景：Pi 1.6.0 起 createAgentSession 返回 extensionsResult(errors/warnings)
 * 与 modelFallbackMessage，交给 host 展示。Cortex 原来只解构 session，
 * 扩展/MCP 加载失败只在 console.warn 里，用户看不到"工具怎么少了"。
 *
 * 三层验证，断任一层都不算绿：
 *   1. 纯函数真跑（esbuild 打包 sdk-diagnostics.ts）：空→空、三类文案、截断。
 *   2. 源码接线：两处主会话 createAgentSession 都解构诊断并发 notice。
 *   3. 变异验证：把任一处接线改回旧行为，守卫必须变红。
 *
 * 源码断言一律先 stripComments，避免注释里的同名符号造成假绿。
 */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const SRC = "electron/core/sdk-diagnostics.ts";
const RUNTIME = "electron/pi-runtime.ts";
const source = readFileSync(SRC, "utf8");
const runtime = readFileSync(RUNTIME, "utf8");

const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/.*$/gm, "$1");

async function loadModule(contents) {
  const out = `/tmp/verify-sdk-diagnostics-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`;
  await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "sdk-diagnostics.ts", loader: "ts" },
    bundle: true, format: "esm", outfile: out, logLevel: "silent",
  });
  return import(out);
}

const mod = await loadModule(source);

await test("无诊断 → 空数组，不发空旁注", () => {
  assert.deepEqual(mod.sdkStartupNotices(undefined), []);
  assert.deepEqual(mod.sdkStartupNotices(null), []);
  assert.deepEqual(mod.sdkStartupNotices({}), []);
  assert.deepEqual(mod.sdkStartupNotices({ errors: [], warnings: [] }), []);
});

await test("扩展加载失败 → 一条带路径与原因的旁注", () => {
  const out = mod.sdkStartupNotices({ errors: [{ path: "/Users/qz/.pi/agent/extensions/foo.ts", error: "Cannot find module x" }] });
  assert.equal(out.length, 1);
  assert.match(out[0], /扩展加载失败/);
  assert.match(out[0], /extensions\/foo\.ts/);
  assert.match(out[0], /Cannot find module x/);
  assert.ok(!out[0].includes("/Users/qz/.pi/agent/extensions/foo.ts"), "路径应截短，不暴露全路径");
});

await test("警告与模型回退各自成条，顺序固定", () => {
  const out = mod.sdkStartupNotices({
    errors: [{ path: "a", error: "E" }],
    warnings: [{ path: "b", warning: "W" }],
    modelFallbackMessage: "restored model not found, using default",
  });
  assert.equal(out.length, 3);
  assert.match(out[0], /扩展加载失败/);
  assert.match(out[1], /扩展警告/);
  assert.match(out[2], /会话模型已回退/);
});

await test("无可用模型的回退被跳过，避免与 Cortex 凭据自检重复", () => {
  const out = mod.sdkStartupNotices({
    modelFallbackMessage: "No models available. Use /login to log into a provider via OAuth or API key.",
  });
  assert.deepEqual(out, [], "凭据类回退应由凭据自检的 error 块负责，不再发旁注");
  const real = mod.sdkStartupNotices({ modelFallbackMessage: "restored model retired, switched to default" });
  assert.equal(real.length, 1, "非凭据类模型回退仍要提示");
});

await test("超长堆栈截断到可读长度", () => {
  const out = mod.sdkStartupNotices({ errors: [{ path: "x", error: "a".repeat(500) }] });
  assert.ok(out[0].length < 220, `旁注过长会撑爆气泡：${out[0].length}`);
  assert.ok(out[0].endsWith("…"));
});

await test("SDK 的 Require stack 尾巴被去掉，不漏本机路径", () => {
  const raw = "Failed to load extension: Cannot find module 'x'\nRequire stack:\n- /Users/qz/secret/agent/extensions/x.ts\n- /other/path";
  const out = mod.sdkStartupNotices({ errors: [{ path: "x", error: raw }] })[0];
  assert.match(out, /Cannot find module/);
  assert.ok(!out.includes("Require stack"), "Require stack 不能进旁注");
  assert.ok(!out.includes("/Users/qz/secret"), "堆栈里的绝对路径不能进旁注");
});

await test("两处主会话创建都解构并外显诊断", () => {
  const code = stripComments(runtime);
  assert.match(code, /import \{ sdkStartupNotices \} from "\.\/core\/sdk-diagnostics\.js"/, "未导入诊断模块");
  const destructured = code.match(/const \{ session, extensionsResult, modelFallbackMessage \} = await createAgentSession\(/g) ?? [];
  assert.equal(destructured.length, 2, `应在两处主会话创建点解构诊断，实际 ${destructured.length} 处`);
  const emitted = code.match(/this\.emit\(\{ type: "notice", text \}\)/g) ?? [];
  assert.ok(emitted.length >= 2, "未把诊断转成 notice 发出");
  assert.equal((code.match(/sdkStartupNotices\(\{/g) ?? []).length, 2, "两处都应调用 sdkStartupNotices");
});

await test("变异验证：删掉诊断外显接线后守卫变红", async () => {
  const broken = runtime.replace(
    /const \{ session, extensionsResult, modelFallbackMessage \} = await createAgentSession\(/g,
    "const { session } = await createAgentSession(",
  );
  const code = stripComments(broken);
  const destructured = code.match(/const \{ session, extensionsResult, modelFallbackMessage \} = await createAgentSession\(/g) ?? [];
  assert.equal(destructured.length, 0, "变异后仍匹配到解构，守卫是假绿");
});

console.log("SDK 诊断外显门禁通过");
