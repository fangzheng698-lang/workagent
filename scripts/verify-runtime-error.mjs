/**
 * 门禁：对话里遇到 402 / 其它运行时错误时，用户必须看到一条能照着做的提示。
 *
 * 覆盖三层，任何一层断了都不算绿：
 *   1. 措辞分类（真跑 src/runtime-error.ts）
 *   2. 链路接线（error 事件格式化、send 的 catch/finally、pushFrom 放行、
 *      agent_end 空回复兜底、prompt 抛出空回复原因）
 *   3. 变异验证（把任一层改回旧行为，守卫必须变红）
 *
 * 源码级断言一律先 stripComments —— 注释里写了同名符号会让断言恒真。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const SRC = "src/runtime-error.ts";
const source = readFileSync(SRC, "utf8");

/** 把 TS 源码（可先变异）打包成真能 import 的 ESM。 */
async function loadModule(contents) {
  const out = `/tmp/verify-runtime-error-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`;
  await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "runtime-error.ts", loader: "ts" },
    bundle: true, format: "esm", outfile: out, logLevel: "silent",
  });
  const mod = await import(`file://${out}?t=${Date.now()}`);
  rmSync(out, { force: true });
  return mod;
}

const mod = await loadModule(source);

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const read = (p) => strip(readFileSync(p, "utf8"));
const ui = read("src/usePiRuntime.ts");
const main = read("electron/main.ts");
const runtime = read("electron/pi-runtime.ts");
const errSrc = strip(source);

/**
 * 只截 send() 的函数体。全文件搜 `finally {` 会命中别处的 finally，
 * 变异验证抓不到「把 send 的 finally 删掉」—— 第一版就栽在这里。
 */
function sendBody(src) {
  const start = src.indexOf("const send = useCallback(");
  if (start < 0) return "";
  const end = src.indexOf("\n  }, []);", start);
  return end > start ? src.slice(start, end) : "";
}

/** 一整组源码接线断言，供正常源码与变异源码共用。 */
function assertWiring({ ui, main, runtime, errSrc }) {
  const send = sendBody(ui);
  assert.ok(send, "找不到 send() 函数体");
  assert.match(errSrc, /\\b402\\b/, "402 必须被显式识别");
  assert.match(ui, /describeRuntimeError\(e\.message\)/, "error 事件要格式化");
  assert.match(ui, /turnErrorReportedRef/, "同一轮两条回程要去重");
  assert.match(send, /describeRuntimeError\(r\.error\)/, "prompt 的 {ok:false} 要格式化");
  assert.match(send, /NO_RESPONSE_TIMEOUT_MS/, "零响应看门狗要接线");
  assert.match(send, /NO_RESPONSE_MESSAGE/, "零响应提示要画出来");
  assert.match(send, /try \{/, "send 必须包住 b.prompt");
  assert.match(send, /catch \(err\)/, "send 必须接住 IPC rejection");
  assert.match(send, /finally \{/, "send 必须有 finally 复位执行态");
  assert.match(send, /setStreaming\(false\)/, "无论事件有没有送到都要收执行态");
  assert.match(main, /registeredKey && e\.type !== "error" && e\.type !== "retry"/, "pushFrom 不能掐断 error / retry 事件");
  assert.match(runtime, /lastTurnError/, "空回复原因要带回 prompt 的调用栈");
  assert.match(runtime, /emptyTurn/, "空回复轮次必须被判为失败");
  assert.match(runtime, /!ended\.willRetry/, "即将重试的空回复不能钉成终态错误");
  assert.match(runtime, /模型没有回复：\$\{reason\}/, "prompt 要把空回复抛给 pi:prompt");
  assert.match(ui, /retryClearDelayMs/, "重试条必须按宣告的等待自行收口");
  assert.match(ui, /appendRuntimeError/, "同一轮重复错误不能叠两块");
  assert.match(ui, /RUNTIME_ERROR_DISMISS_MS/, "终态错误必须有消失时间");
  assert.match(errSrc, /NETWORK_RE/, "连接失败必须先于额度分类");
}

test("402 / 额度不足被认成 quota，并给出可操作提示", () => {
  for (const raw of [
    '{"error":{"message":"成员余额不足","type":"permission_error"}}',
    "HTTP 402 Payment Required",
    "insufficient_quota",
    "账户额度不足，请充值",
  ]) {
    assert.equal(mod.classifyRuntimeError(raw), "quota", raw);
    const text = mod.describeRuntimeError(raw);
    assert.match(text, /额度不足/);
    assert.match(text, /测试连通/);
    assert.match(text, /充值|更换 API Key/);
    assert.ok(text.length < 400, "不能把整段 SDK 堆栈塞进气泡");
  }
});

test("其它网关错误各自归到正确的一类", () => {
  assert.equal(mod.classifyRuntimeError("401 Unauthorized"), "auth");
  assert.equal(mod.classifyRuntimeError("invalid_api_key"), "auth");
  assert.equal(mod.classifyRuntimeError("429 Too Many Requests"), "rate-limit");
  assert.equal(mod.classifyRuntimeError("model not found"), "config");
  assert.equal(mod.classifyRuntimeError("fetch failed: ECONNRESET"), "network");
  assert.equal(mod.classifyRuntimeError("网关 502"), "unavailable");
  assert.equal(mod.classifyRuntimeError("宿主进程已退出"), "unavailable");
  assert.equal(mod.classifyRuntimeError(""), "no-reply");
  assert.equal(mod.classifyRuntimeError("模型没有返回内容"), "no-reply");
  assert.equal(mod.classifyRuntimeError("某个没见过的内部错误"), "unknown");
  assert.match(mod.describeRuntimeError("401 Unauthorized"), /API Key 无效/);
  assert.match(mod.describeRuntimeError(""), /测试连通/);
});

test("连接失败不能被空回复猜测句改写成额度不足", () => {
  const raw = "Connection error: connect ENETUNREACH 43.179.238.22:443。本轮没有收到任何模型回复（可能是网关额度不足、Key 无效或网络异常）";
  assert.equal(mod.classifyRuntimeError(raw), "network");
  const text = mod.describeRuntimeError(raw);
  const headline = text.split("原始信息：")[0];
  assert.match(text, /网络不可达/);
  assert.doesNotMatch(headline, /额度不足|网关 402/);
  assert.match(text, /ENETUNREACH/);
});

test("重试条按宣告的等待自行收口，终态错误不会永久留下", () => {
  assert.equal(mod.retryClearDelayMs(4000, 1_000, 1_000), 6_000);
  assert.equal(mod.retryClearDelayMs(4000, 8_000, 1_000), 0);
  assert.equal(mod.RUNTIME_ERROR_DISMISS_MS, 12_000);
  assert.match(ui, /retryClearDelayMs/);
  assert.match(ui, /RUNTIME_ERROR_DISMISS_MS/);
  assert.match(ui, /appendRuntimeError/);
  assert.match(runtime, /willRetry/);
  assert.match(main, /e\.type !== "retry"/);
});

test("未知错误保留原文，不会被吞成空提示", () => {
  const raw = "某个没见过的内部错误";
  assert.equal(mod.describeRuntimeError(raw), raw);
  const long = "x".repeat(600);
  assert.ok(mod.describeRuntimeError(long).endsWith("…"));
});

test("零响应看门狗常量可用且带排查指引", () => {
  assert.equal(mod.NO_RESPONSE_TIMEOUT_MS, 30_000);
  assert.match(mod.NO_RESPONSE_MESSAGE, /测试连通/);
  assert.match(mod.NO_RESPONSE_MESSAGE, /额度不足|Key 无效|网络/);
});

test("源码接线：三层都在", () => {
  assertWiring({ ui, main, runtime, errSrc });
});

test("变异验证：把任一层改回旧行为，守卫必须变红", () => {
  const stripAll = (s, token) => s.split(token).join("NEVER_MATCH_THIS");
  const mutations = [
    ["错误事件不再格式化", { ui: ui.replace("describeRuntimeError(e.message)", "e.message") }],
    ["pushFrom 重新掐断 error", { main: main.replace('registeredKey && e.type !== "error"', "registeredKey") }],
    ["去掉空回复兜底", { runtime: stripAll(runtime, "emptyTurn") }],
    ["去掉空回复原因回传", { runtime: stripAll(runtime, "lastTurnError") }],
    ["去掉 send 的 finally", { ui: ui.replace(/(const send = useCallback\([\s\S]*?)finally \{/, "$1/* mutated */ {") }],
    ["去掉 send 的看门狗", { ui: ui.replace(/NO_RESPONSE_TIMEOUT_MS/g, "NEVER_MATCH_THIS") }],
    ["去掉 402 识别", { errSrc: errSrc.replace("\\b402\\b", "NEVER402") }],
    ["去掉网络优先识别", { errSrc: errSrc.replace(/NETWORK_RE/g, "NEVER_MATCH_THIS") }],
    ["重试期间重新钉错误", { runtime: stripAll(runtime, "willRetry") }],
    ["重试结束事件重新被闸门丢掉", { main: main.replace('&& e.type !== "retry"', "") }],
    ["重试条不再自行收口", { ui: stripAll(ui, "retryClearDelayMs") }],
  ];
  for (const [label, patch] of mutations) {
    const src = { ui, main, runtime, errSrc, ...patch };
    assert.throws(() => assertWiring(src), `变异「${label}」没有被守卫抓到`);
  }
});

test("行为变异：删掉 402 正则后，纯 402 文本不再被认成额度问题", async () => {
  const mutated = await loadModule(source.replace("\\b402\\b", "NEVER402"));
  assert.equal(mutated.classifyRuntimeError("HTTP 402 rejected"), "unknown");
  assert.equal(mod.classifyRuntimeError("HTTP 402 rejected"), "quota");
});
