/**
 * 模型可靠性路由门禁。
 *
 * 守的是「不静默换模型」，不是「失败了总能换到一条能用的路」。
 * 决策函数是纯的，这里直接跑它；接线用去注释后的源码断言，
 * 防止函数写了、运行时没挂上。
 *
 * 假绿记录（写判据时避开）：
 *   · 只断言 notice 非空 —— overflow / 鉴权失败时若误填 notice 也会过。
 *     所以每条都同时断言 route 身份和 stayedBecause。
 *   · 只断言源码里出现 decideModelRoute —— 注释里写一遍就满足。
 *     接线断言先剥注释，再要求 registerVirtualModel 与 decideModelRoute
 *     出现在同一段 start() 里。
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

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const esbuildBin = fs
  .readdirSync(path.join(root, "node_modules/@esbuild"))
  .map((d) => path.join(root, "node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-model-route-"));
const out = path.join(tmpDir, "model-route.mjs");
const catalogOut = path.join(tmpDir, "catalog.mjs");
execFileSync(esbuildBin, [
  path.join(root, "electron/core/model-route.ts"),
  "--format=esm",
  "--platform=node",
  "--bundle",
  `--outfile=${out}`,
], { stdio: "pipe" });
execFileSync(esbuildBin, [
  path.join(root, "electron/core/custom-provider.ts"),
  "--format=esm",
  "--platform=node",
  "--bundle",
  `--outfile=${catalogOut}`,
], { stdio: "pipe" });

const mod = await import(pathToFileURL(out).href);
const catalog = await import(pathToFileURL(catalogOut).href);
const {
  VIRTUAL_ROUTE_ID,
  classifyRouteFailure,
  decideModelRoute,
  rememberPhysicalRoute,
  sanitizeFallbackChain,
} = mod;

const selected = { providerId: "baizhi", model: "deepseek-flash" };
const backup = { providerId: "baizhi", model: "deepseek-pro" };
const third = { providerId: "other", model: "other-model" };

function decide(extra) {
  return decideModelRoute({ selected, ...extra });
}

check("虚拟模型 id 不是物理模型名（撞名会被 SDK 拒绝注册）", () => {
  assert.equal(VIRTUAL_ROUTE_ID, "cerebro-route");
  assert.notEqual(VIRTUAL_ROUTE_ID, selected.model);
});

check("ENETUNREACH 是暂时故障，不是计费或未知", () => {
  assert.equal(classifyRouteFailure("connect ENETUNREACH 43.179.238.22:443").kind, "transient");
  assert.equal(classifyRouteFailure("connect EHOSTUNREACH 10.0.0.1:443").kind, "transient");
});

check("没配链：重试也停在选中模型，且不发换路说明", () => {
  const d = decide({
    reason: "retry",
    failure: { kind: "transient" },
    sameRouteAttempts: 9,
  });
  assert.deepEqual(d.route, selected);
  assert.equal(d.notice, "");
  assert.equal(d.stayedBecause, "no_chain");
});

check("用户轮 / 续写 / 直连：即使失败文案像 503 也不换", () => {
  for (const reason of ["user", "continuation", "direct"]) {
    const d = decide({
      reason,
      chain: [backup],
      failure: { kind: "transient" },
      sameRouteAttempts: 9,
    });
    assert.deepEqual(d.route, selected, reason);
    assert.equal(d.notice, "", reason);
    assert.equal(d.stayedBecause, "not_retry", reason);
  }
});

check("钉死子任务传空链：父链不会被函数自己补上", () => {
  const d = decide({
    reason: "retry",
    chain: [],
    failure: { kind: "transient" },
    sameRouteAttempts: 9,
  });
  assert.deepEqual(d.route, selected);
  assert.equal(d.stayedBecause, "pinned");
  assert.equal(d.notice, "");
});

check("上下文溢出不换路（压缩的事，不是换模型的事）", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    failure: classifyRouteFailure("maximum context length exceeded"),
    sameRouteAttempts: 9,
  });
  assert.equal(d.failureKind ?? d.stayedBecause, "overflow");
  assert.deepEqual(d.route, selected);
  assert.equal(d.notice, "");
});

check("同一条路还没重试够：不换", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    failure: { kind: "transient" },
    sameRouteAttempts: 1,
    sameRouteRetries: 2,
  });
  assert.deepEqual(d.route, selected);
  assert.equal(d.stayedBecause, "retries_remaining");
  assert.equal(d.notice, "");
});

check("暂时故障且同路重试已尽：换成用户写的下一条，并给出说明", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    failure: { kind: "transient" },
    sameRouteAttempts: 2,
  });
  assert.deepEqual(d.route, backup);
  assert.equal(d.stayedBecause, "switched");
  assert.match(d.notice, /deepseek-flash/);
  assert.match(d.notice, /deepseek-pro/);
  assert.equal(d.state.index, 1);
});

check("换过之后的续写停在新路上，不跳回主路，也不再发一次说明", () => {
  const first = decide({
    reason: "retry",
    chain: [backup],
    failure: { kind: "transient" },
    sameRouteAttempts: 2,
  });
  const next = decide({
    reason: "continuation",
    chain: [backup],
    state: first.state,
  });
  assert.deepEqual(next.route, backup);
  assert.equal(next.notice, "");
  assert.equal(next.stayedBecause, "not_retry");
});

check("短限流（供应商说 5 秒恢复）不换路", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    failure: { kind: "rate_limit", retryAfterSeconds: 5 },
    sameRouteAttempts: 9,
  });
  assert.deepEqual(d.route, selected);
  assert.equal(d.stayedBecause, "short_rate_limit");
  assert.equal(d.notice, "");
});

check("长限流且同路重试已尽：可以换", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    failure: { kind: "rate_limit", retryAfterSeconds: 120 },
    sameRouteAttempts: 2,
  });
  assert.deepEqual(d.route, backup);
  assert.equal(d.stayedBecause, "switched");
});

check("鉴权 / 内容策略 / 未知错误：不换", () => {
  for (const kind of ["auth", "content_policy", "unknown"]) {
    const d = decide({
      reason: "retry",
      chain: [backup],
      failure: { kind },
      sameRouteAttempts: 9,
    });
    assert.deepEqual(d.route, selected, kind);
    assert.equal(d.notice, "", kind);
    assert.equal(d.stayedBecause, "not_fallback", kind);
  }
});

check("计费被拒：不换，且把当前路记进 rejected，后面也不跳回去", () => {
  const d = decide({
    reason: "retry",
    chain: [backup, third],
    state: { index: 1, rejected: [] },
    failure: { kind: "billing" },
    sameRouteAttempts: 9,
  });
  assert.deepEqual(d.route, backup);
  assert.equal(d.stayedBecause, "not_fallback");
  assert.equal(d.notice, "");
  assert.ok(d.state.rejected.some((r) => r.model === backup.model));
});

check("链用尽：停在最后一条，不再发明下一条", () => {
  const d = decide({
    reason: "retry",
    chain: [backup],
    state: { index: 1, rejected: [] },
    failure: { kind: "transient" },
    sameRouteAttempts: 9,
  });
  assert.deepEqual(d.route, backup);
  assert.equal(d.stayedBecause, "chain_exhausted");
  assert.equal(d.notice, "");
});

check("清洗：缺字段、重复、与主路相同的项都丢掉", () => {
  const cleaned = sanitizeFallbackChain([
    { providerId: "baizhi", model: "deepseek-flash" },
    { providerId: " ", model: "x" },
    { providerId: "baizhi", model: "deepseek-pro" },
    { providerId: "baizhi", model: "deepseek-pro" },
    null,
    "nope",
  ], selected);
  assert.deepEqual(cleaned, [backup]);
});

check("SDK 丢掉 failed 时，用上次记下的 503 正文换路", () => {
  const stayed = decide({
    reason: "retry",
    chain: [backup],
    state: rememberPhysicalRoute({ index: 0, rejected: [] }, selected),
    sameRouteAttempts: 2,
  });
  assert.equal(stayed.stayedBecause, "not_fallback");
  const carried = decide({
    reason: "retry",
    chain: [backup],
    state: { ...rememberPhysicalRoute({ index: 0, rejected: [] }, selected), lastError: "503 service unavailable" },
    sameRouteAttempts: 2,
  });
  assert.equal(carried.stayedBecause, "switched");
  assert.deepEqual(carried.route, backup);
  assert.match(carried.notice, /已改用/);
});

check("分类：溢出 / 计费 / 短限流秒数 / 暂时故障", () => {
  assert.equal(classifyRouteFailure("context_length_exceeded").kind, "context_overflow");
  assert.equal(classifyRouteFailure("insufficient_quota").kind, "billing");
  assert.equal(classifyRouteFailure("401 invalid api key").kind, "auth");
  const rate = classifyRouteFailure("429 rate limit, retry-after 8s");
  assert.equal(rate.kind, "rate_limit");
  assert.equal(rate.retryAfterSeconds, 8);
  assert.equal(classifyRouteFailure("502 bad gateway").kind, "transient");
  assert.equal(classifyRouteFailure("").kind, "unknown");
});

function stripComments(src) {
  return src
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/*"))
    .join("\n");
}

check("运行时在 start() 里挂上路由器，route() 走决策函数而不是另一套循环", () => {
  const src = stripComments(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
  const start = src.indexOf("async start()");
  assert.ok(start >= 0, "找不到 start()");
  const assigned = src.indexOf("this.session = session", start);
  assert.ok(assigned > start, "start() 里找不到会话赋值");
  const startBody = src.slice(start, assigned);
  assert.match(startBody, /installFallbackRouter\(/);
  assert.match(startBody, /VIRTUAL_ROUTE_ID/);
  // 选中的物理模型不能再直接钉进会话，否则虚拟路由器永远不会被问到。
  assert.doesNotMatch(startBody, /model:\s*pinnedModel\b/);

  const install = src.indexOf("registerVirtualModel(");
  assert.ok(install >= 0, "找不到 registerVirtualModel");
  const installBody = src.slice(Math.max(0, install - 800), install + 3200);
  assert.match(installBody, /registerVirtualModel\(/);
  assert.match(installBody, /decideModelRoute\(/);
  assert.match(installBody, /classifyRouteFailure\(/);
  assert.match(installBody, /pendingError/);
  assert.match(installBody, /rememberPhysicalRoute\(/);
});

check("worker 仍钉物理模型：子任务不走父会话的备用链", () => {
  const src = stripComments(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
  const at = src.indexOf("const makeSession = async");
  assert.ok(at >= 0, "找不到 worker makeSession");
  const body = src.slice(at, at + 4000);
  assert.match(body, /model:\s*pinnedModel\b/);
  assert.doesNotMatch(body, /registerVirtualModel\(/);
  assert.doesNotMatch(body, /VIRTUAL_ROUTE_ID/);
});

check("设置清洗保留用户写的链，脏值不进盘", () => {
  const src = stripComments(fs.readFileSync(path.join(root, "electron/core/settings-store.ts"), "utf8"));
  assert.match(src, /fallbackChain/);
  assert.match(src, /sanitizeFallbackChain\(/);
});

check("选择器能编辑有序备用，且保存不重启会话", () => {
  const src = stripComments(fs.readFileSync(path.join(root, "src/ModelPicker.tsx"), "utf8"));
  assert.match(src, /备用顺序/);
  assert.match(src, /OpenAI 兼容/);
  assert.match(src, /Anthropic 兼容/);
  assert.match(src, /fallbackChain/);
  const saveAt = src.indexOf("const saveChain");
  assert.ok(saveAt >= 0, "找不到 saveChain");
  const saveBody = src.slice(saveAt, saveAt + 700);
  assert.match(saveBody, /fallbackChain:\s*next/);
  assert.doesNotMatch(saveBody, /rt\.start\(/);
  // 当前正在用的模型不能出现在「加入」按钮里。
  assert.match(src, /gw\?\.providerId === m\.providerId && gw\?\.model === m\.model/);
});

check("备用链热更新：保存后下一轮读新链，不封死在启动闭包里", () => {
  const runtime = stripComments(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
  assert.match(runtime, /setFallbackChain\(chain: ModelRouteRef\[\]\)/);
  assert.match(runtime, /this\.opts\.fallbackChain = chain/);
  const install = runtime.indexOf("registerVirtualModel(");
  assert.ok(install >= 0, "找不到 registerVirtualModel");
  const body = runtime.slice(Math.max(0, install - 400), install + 1800);
  assert.match(body, /chain: this\.opts\.fallbackChain/);
  assert.doesNotMatch(body, /const chain = this\.opts\.fallbackChain/);
  const main = stripComments(fs.readFileSync(path.join(root, "electron/main.ts"), "utf8"));
  assert.match(main, /patch\.fallbackChain/);
  assert.match(main, /setFallbackChain\(settings\.fallbackChain/);
});

check("同地址的备用并进同一条 provider，窗口按各自模型算", () => {
  const built = catalog.fallbackCatalog(
    { providerId: "baizhi", model: "deepseek-flash", baseUrl: "https://gw.example/v1", apiKey: "sk-a", limits: { window: 128000, maxTokens: 8192 } },
    [{ providerId: "baizhi", model: "deepseek-pro", baseUrl: "https://gw.example/v1", apiKey: "sk-a" }],
  );
  assert.ok(built, "同地址目录应能合成");
  const models = built.file.providers.baizhi.models;
  assert.deepEqual(models.map((m) => m.id), ["deepseek-flash", "deepseek-pro"]);
  assert.equal(models[0].contextWindow, 128000);
  assert.ok(models[1].contextWindow >= 128000);
  assert.equal(built.routes[1].registered.providerId, "baizhi");
});

check("Anthropic 兼容写进目录，且不与同地址的 OpenAI 兼容并成一条", () => {
  const built = catalog.fallbackCatalog(
    { providerId: "gw", model: "claude", baseUrl: "https://gw.example", apiKey: "sk-a", api: "anthropic-messages" },
    [{ providerId: "gw", model: "deepseek", baseUrl: "https://gw.example", apiKey: "sk-a", api: "openai-completions" }],
  );
  assert.ok(built);
  assert.equal(built.file.providers.gw.api, "anthropic-messages");
  assert.equal(built.routes[1].registered.providerId, "gw--fb1");
  assert.equal(built.file.providers["gw--fb1"].api, "openai-completions");
});

check("不同地址不能并进同一条 provider：拆开并记下对照", () => {
  const built = catalog.fallbackCatalog(
    { providerId: "baizhi", model: "deepseek-flash", baseUrl: "https://a.example/v1", apiKey: "sk-a" },
    [{ providerId: "baizhi", model: "qwen-plus", baseUrl: "https://b.example/v1", apiKey: "sk-b" }],
  );
  assert.ok(built);
  assert.equal(built.file.providers.baizhi.baseUrl, "https://a.example/v1");
  /*
   * 选中端点改用 `$CEREBRO_LLM_API_KEY`：Pi 每次请求从 process.env 解析，
   * 设置页换 key 才能即时生效。写死字面量时目录被 load 进内存后再也换不掉，
   * 用户换了有额度的 key 仍会一直收到旧 key 的 402。
   */
  assert.equal(built.file.providers.baizhi.apiKey, "$CEREBRO_LLM_API_KEY");
  assert.equal(built.file.providers.baizhi.models.length, 1);
  const split = built.routes.find((row) => row.requested.model === "qwen-plus");
  assert.ok(split);
  assert.notEqual(split.registered.providerId, "baizhi");
  assert.equal(built.file.providers[split.registered.providerId].baseUrl, "https://b.example/v1");
  assert.equal(built.file.providers[split.registered.providerId].apiKey, "sk-b");
});

check("启动参数把备用链和已保存端点都传进运行时", () => {
  const src = stripComments(fs.readFileSync(path.join(root, "electron/main.ts"), "utf8"));
  const at = src.indexOf("new PiRuntime");
  assert.ok(at >= 0, "找不到 PiRuntime 构造");
  const body = src.slice(at, at + 1800);
  assert.match(body, /fallbackChain:\s*settings\.fallbackChain/);
  assert.match(body, /savedModels:\s*settings\.models/);
});

if (fails > 0) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n模型路由门禁通过");
