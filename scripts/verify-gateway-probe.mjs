/**
 * 网关「测试连通」+「重新配置必须生效」门禁。
 *
 * 守的是这次故障的两个断点：
 *   1. 额度不足（402）必须能被用户一眼看到，而不是"发消息没反应"；
 *   2. 换 key / 换模型后，运行中的 runtime 不能继续拿旧配置发请求。
 *
 * 真发请求：起一个只绑 127.0.0.1 的 mock 网关，逐个验 200 / 402 / 401 /
 * 404 / 超时 / 拒连。接线用「剥注释后的源码断言」，防止函数写了却没挂上。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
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
const checkAsync = async (label, fn) => {
  try {
    await fn();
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-gateway-probe-"));
function bundle(entry, name) {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [path.join(root, entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`], { stdio: "pipe" });
  return import(pathToFileURL(out).href);
}
const probeMod = await bundle("electron/core/gateway-probe.ts", "probe.mjs");
const gatewayMod = await bundle("electron/core/gateway.ts", "gateway.mjs");
const catalogMod = await bundle("electron/core/custom-provider.ts", "catalog.mjs");
const { probeGateway } = probeMod;
const { gatewaySignature, resolveGateway } = gatewayMod;
const { fallbackCatalog } = catalogMod;

/** 剥掉注释再断言接线：注释里写一遍不该算数。 */
function src(rel) {
  return fs.readFileSync(path.join(root, rel), "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/* ─────────────── mock 网关 ─────────────── */

const seen = [];
let behavior = { status: 200, body: { choices: [{ message: { content: "pong" } }] }, delayMs: 0 };
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    seen.push({ url: req.url, headers: req.headers, body: raw });
    const reply = () => {
      res.writeHead(behavior.status, { "content-type": "application/json" });
      res.end(typeof behavior.body === "string" ? behavior.body : JSON.stringify(behavior.body));
    };
    if (behavior.delayMs) setTimeout(reply, behavior.delayMs);
    else reply();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const cfg = (over = {}) => ({
  baseUrl, apiKey: "sk-placeholder0000000000000006", model: "deepseek-flash",
  providerId: "baizhi", api: "openai-completions", ...over,
});

const envBefore = process.env.CEREBRO_LLM_API_KEY;

/* ─────────────── 探测结果 ─────────────── */

await checkAsync("200：判成功，并显示模型可用 / 额度可用", async () => {
  behavior = { status: 200, body: { choices: [{ message: { content: "pong" } }] }, delayMs: 0 };
  const r = await probeGateway(cfg());
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.endpoint, `${baseUrl}/chat/completions`);
  assert.match(r.message, /连通正常/);
  assert.match(r.message, /额度可用/);
  assert.ok(r.latencyMs >= 0);
});

await checkAsync("★ 402 余额不足：判失败，并把网关原文「成员余额不足」带回来", async () => {
  behavior = { status: 402, body: { error: { message: "成员余额不足" } }, delayMs: 0 };
  const r = await probeGateway(cfg());
  assert.equal(r.ok, false);
  assert.equal(r.status, 402);
  assert.match(r.message, /额度不足/);
  assert.match(r.message, /成员余额不足/);
});

await checkAsync("401：明确提示 API Key 无效", async () => {
  behavior = { status: 401, body: { error: { message: "invalid api key" } }, delayMs: 0 };
  const r = await probeGateway(cfg());
  assert.equal(r.ok, false);
  assert.match(r.message, /API Key 无效/);
  assert.match(r.message, /invalid api key/);
});

await checkAsync("404：明确提示地址或模型不存在", async () => {
  behavior = { status: 404, body: { error: "model not found" }, delayMs: 0 };
  const r = await probeGateway(cfg());
  assert.equal(r.ok, false);
  assert.match(r.message, /地址或模型不存在/);
});

await checkAsync("HTTP 200 包错误体：不能算连通", async () => {
  behavior = { status: 200, body: { error: { message: "quota exhausted" } }, delayMs: 0 };
  const r = await probeGateway(cfg());
  assert.equal(r.ok, false);
  assert.match(r.message, /内容其实是错误/);
});

await checkAsync("超时：给出超时结论而不是笼统失败", async () => {
  behavior = { status: 200, body: { choices: [] }, delayMs: 1500 };
  const r = await probeGateway(cfg(), 250);
  assert.equal(r.ok, false);
  assert.equal(r.status, null);
  assert.match(r.message, /超时/);
});

await checkAsync("拒连：给出网络结论", async () => {
  const r = await probeGateway(cfg({ baseUrl: "http://127.0.0.1:9" }), 800);
  assert.equal(r.ok, false);
  assert.equal(r.status, null);
  assert.match(r.message, /连不上网关/);
});

await checkAsync("缺字段 / 非法地址：不发请求也能给出原因", async () => {
  const before = seen.length;
  const a = await probeGateway(cfg({ apiKey: "" }));
  const b = await probeGateway(cfg({ baseUrl: "ftp://x" }));
  assert.equal(a.ok, false);
  assert.equal(b.ok, false);
  assert.equal(seen.length, before);
});

await checkAsync("Anthropic 兼容：走 /v1/messages + x-api-key", async () => {
  behavior = { status: 200, body: { content: [{ type: "text", text: "pong" }] }, delayMs: 0 };
  const before = seen.length;
  const r = await probeGateway(cfg({ api: "anthropic-messages" }));
  assert.equal(r.ok, true);
  assert.equal(r.endpoint, `${baseUrl}/v1/messages`);
  const hit = seen[before];
  assert.equal(hit.headers["x-api-key"], "sk-placeholder0000000000000006");
  assert.equal(hit.headers["anthropic-version"], "2023-06-01");
  assert.equal(hit.headers.authorization, undefined);
});

check("★ 探测不污染 process.env / 不写设置文件", () => {
  assert.equal(process.env.CEREBRO_LLM_API_KEY, envBefore, "探测绝不能改运行时的 key");
  const probeSrc = src("electron/core/gateway-probe.ts");
  assert.ok(!/process\.env\s*=/s.test(probeSrc), "探测函数里出现写 process.env");
  assert.ok(!/writeFile|saveSettings|mkdirSync/.test(probeSrc), "探测函数里出现写盘");
});

/* ─────────────── 重新配置必须生效 ─────────────── */

check("★ 指纹含 key：只换 key 也必须变", () => {
  const a = gatewaySignature(cfg());
  const b = gatewaySignature(cfg({ apiKey: "sk-placeholder0000000000000007" }));
  assert.notEqual(a, b);
  assert.equal(gatewaySignature(cfg()), a, "同样配置指纹必须稳定");
  assert.ok(!a.includes("sk-placeholder0000000000000006"), "指纹不能带明文 key（会被写进日志）");
});

check("指纹覆盖协议与端点", () => {
  assert.notEqual(gatewaySignature(cfg()), gatewaySignature(cfg({ api: "anthropic-messages" })));
  assert.notEqual(gatewaySignature(cfg()), gatewaySignature(cfg({ baseUrl: "https://other.example.com/v1" })));
  assert.equal(gatewaySignature(null), "");
});

check("★ resolveGateway 回传 api（以前丢了，Anthropic 配置静默失效）", () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-envroot-"));
  const g = resolveGateway(emptyRoot, cfg({ api: "anthropic-messages" }));
  assert.equal(g.api, "anthropic-messages");
  assert.equal(g.apiKey, "sk-placeholder0000000000000006");
});

/**
 * 用户配什么模型就是什么模型（2026-11-10）。
 *
 * 以前 model 缺省兜底成 "deepseek-flash"、providerId 兜底成 "baizhi"：
 * 用户只填了地址和 key，请求照样发出去，用的却是他从没选过的模型。
 * 界面上写着 A、实际在用 B —— 静默替换比直接报错更难排查。
 *
 * 现在缺任何一项都返回 null，走既有的「未配置」分支把话说清楚。
 */
check("★ 不替用户猜模型：缺 model / providerId 必须返回未配置", () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-envroot-"));
  const saved = {};
  for (const k of ["CEREBRO_LLM_BASE_URL", "CEREBRO_LLM_API_KEY", "CEREBRO_LLM_MODEL", "CEREBRO_LLM_PROVIDER_ID"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    const full = resolveGateway(emptyRoot, cfg({ model: "deepseek-flash", providerId: "百智" }));
    assert.ok(full, "四项齐全时必须能解析");
    /* 中文 providerId 原样回传，不做任何替换 */
    assert.equal(full.providerId, "百智");
    assert.equal(full.model, "deepseek-flash");

    assert.equal(resolveGateway(emptyRoot, cfg({ model: "", providerId: "百智" })), null, "缺 model 不能塞默认值");
    assert.equal(resolveGateway(emptyRoot, cfg({ model: "deepseek-flash", providerId: "" })), null, "缺 providerId 不能塞默认值");
    assert.equal(resolveGateway(emptyRoot, cfg({ model: "", providerId: "" })), null, "两项都缺更不能猜");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
});

check("★ 模型目录选中端点用 $ENV 引用，换 key 才能即时生效", () => {
  const built = fallbackCatalog({
    baseUrl, apiKey: "sk-placeholder0000000000000006", model: "deepseek-flash", providerId: "baizhi",
  });
  assert.ok(built, "合法选中端点必须生成目录");
  assert.equal(built.file.providers.baizhi.apiKey, "$CEREBRO_LLM_API_KEY");
  assert.ok(!JSON.stringify(built.file).includes("sk-placeholder0000000000000006"), "目录里不该留明文 key");
});

check("★ registerProvider 也用 $ENV（它会覆盖目录里的 provider）", () => {
  const s = src("electron/pi-runtime.ts");
  const block = s.slice(s.indexOf("pi.registerProvider("), s.indexOf("pi.registerProvider(") + 400);
  assert.ok(block.includes('apiKey: "$CEREBRO_LLM_API_KEY"'), "registerProvider 仍把旧 key 固化进对象");
});

check("★ setGateway 换掉 this.gateway + 同步 env（缺一件就仍是旧 key）", () => {
  const s = src("electron/pi-runtime.ts");
  const start = s.indexOf("setGateway(gateway:");
  const block = s.slice(start, start + 500);
  assert.ok(block.includes("this.gateway = next"), "setGateway 没换 this.gateway");
  assert.ok(block.includes("this.syncGatewayEnv(next)"), "setGateway 没同步 process.env");
});

check("★ 保存设置时所有活着（含 parked）的 runtime 都热更", () => {
  const s = src("electron/main.ts");
  assert.ok(/patch\.gateway !== undefined/.test(s));
  assert.ok(/\[runtime, \.\.\.parked\.values\(\)\]/.test(s), "只通知当前 runtime，切回 parked 会话又是旧 key");
});

check("★ pi:start 按指纹强制重建，不复用 parked / 不报假绿", () => {
  const s = src("electron/main.ts");
  assert.ok(/const nextSig = gatewaySignature\(settings\.gateway \?\? null\)/.test(s));
  assert.ok(/gatewayChanged \? undefined : takeParked/.test(s), "网关变了仍复用 parked runtime");
  assert.ok(/rt\.dispose\(\)/.test(s));
  assert.ok(/appliedGatewaySignature = nextSig/.test(s), "没记录本轮真正应用的指纹");
});

check("★ 测试连通 IPC 全链路接线（preload / bridge / 设置页）", () => {
  assert.match(src("electron/main.ts"), /cerebro:gateway:test/);
  assert.match(src("electron/preload.ts"), /testGateway:.*cerebro:gateway:test/s);
  assert.match(src("src/bridge.ts"), /testGateway\(cfg/);
  const page = src("src/pages/SettingsPage.tsx");
  assert.match(page, /测试连通/);
  assert.match(page, /rt\.testGateway\(/);
  assert.match(page, /res === true/, "viewedOnly 仍被当成成功");
  assert.match(src("src/ModelPicker.tsx"), /res === true/, "切换模型仍报假绿");
});

server.closeAllConnections?.();
await new Promise((r) => server.close(r));
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(fails === 0 ? `\n✅ 全部通过（${"gateway-probe"}）` : `\n❌ ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
