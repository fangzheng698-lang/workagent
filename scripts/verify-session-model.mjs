/**
 * 会话级模型门禁（纯逻辑，不启 Electron）。
 *
 * 守的契约：
 *   1. 会话覆盖优先于全局 gateway；没配的会话必须回落全局
 *   2. isSessionModelPinned 只认本会话，不会被另一条会话的覆盖带偏
 *   3. normalize 清洗会话覆盖：半截配置丢掉、null 清除、协议归一
 *   4. 会话级 apiKey 与 gateway 一样落盘加密、读回还原
 *   5. 指纹必须随 key / model / baseUrl 变化（parked 复用判据不能用假指纹）
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = async (label, fn) => {
  try { await fn(); console.log(`✅ ${label}`); }
  catch (e) { fails += 1; console.log(`❌ ${label}\n   ${e.stack || e.message}`); }
};

async function loadModule(entry, tag) {
  const tmp = path.join(os.tmpdir(), `verify-session-model-${tag}-${Date.now()}.mjs`);
  await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", outfile: tmp, logLevel: "silent" });
  return import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
}

const sm = await loadModule("electron/core/session-model.ts", "core");
const ss = await loadModule("electron/core/settings-store.ts", "store");

const A = { baseUrl: "https://a.example/v1", apiKey: "sk-A", model: "model-a", providerId: "prov-a", api: "openai-completions" };
const B = { baseUrl: "https://b.example/v1", apiKey: "sk-B", model: "model-b", providerId: "prov-b", api: "anthropic-messages" };
const settings = {
  gateway: A,
  conversationModels: { convA: B, convB: null },
};

await check("会话覆盖优先，未覆盖会话回落全局", () => {
  assert.deepEqual(sm.resolveSessionGateway(settings, "convA"), B);
  assert.deepEqual(sm.resolveSessionGateway(settings, "convB"), A);
  assert.deepEqual(sm.resolveSessionGateway(settings, "convOther"), A);
  assert.deepEqual(sm.resolveSessionGateway({ conversationModels: { convA: B } }, "convA"), B);
  assert.equal(sm.resolveSessionGateway({ conversationModels: {} }, "convA"), null);
});

await check("pinned 只认本会话", () => {
  assert.equal(sm.isSessionModelPinned(settings, "convA"), true);
  assert.equal(sm.isSessionModelPinned(settings, "convB"), false);
  assert.equal(sm.isSessionModelPinned(settings, ""), false);
});

await check("清除覆盖不改入参", () => {
  const next = sm.withoutSessionModel({ convA: B, convB: A }, "convA");
  assert.deepEqual(Object.keys(next), ["convB"]);
  assert.ok(settings.conversationModels.convA, "原设置不能被就地改写");
});

await check("normalize：保留合法覆盖、丢半截、null 不落盘、协议归一", () => {
  const s = ss.normalizeSettingsForTest({
    ...ss.DEFAULT_SETTINGS,
    gateway: A,
    conversationModels: {
      good: B,
      bad: { baseUrl: "https://x/v1", apiKey: "", model: "m", providerId: "p" },
      cleared: null,
      proto: { ...A, api: "anthropic-messages" },
    },
  });
  assert.deepEqual(Object.keys(s.conversationModels).sort(), ["good", "proto"]);
  assert.equal(s.conversationModels.good.providerId, "prov-b");
  assert.equal(s.conversationModels.proto.api, "anthropic-messages");
});

const cipher = {
  encrypt: (s) => Buffer.from(`X:${s}`, "utf8").toString("base64"),
  decrypt: (b) => Buffer.from(b, "base64").toString("utf8").slice(2),
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-model-"));
const SECRET = "sk-placeholder0000000000000009";
const withSession = {
  ...ss.DEFAULT_SETTINGS,
  gateway: A,
  conversationModels: { convA: { ...A, apiKey: SECRET } },
};

await check("落盘加密 + 读回还原（与 gateway 同一把 cipher）", () => {
  ss.saveSettings(dir, withSession, cipher);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "cerebro-settings.json"), "utf-8"));
  assert.ok(!JSON.stringify(raw).includes(SECRET), "磁盘不能有会话级 key 明文");
  assert.match(raw.conversationModels.convA.apiKey, /^enc:v1:/);
  const loaded = ss.loadSettings(dir, cipher);
  assert.equal(loaded.conversationModels.convA.apiKey, SECRET);
  assert.equal(loaded.gateway.apiKey, A.apiKey);
});

await check("指纹随会话模型的 model / key / baseUrl 变化", () => {
  const sig = sm.sessionGatewaySignature(settings, "convA");
  assert.notEqual(sig, sm.sessionGatewaySignature(settings, "convB"));
  assert.equal(sig, sm.sessionGatewaySignature({ ...settings, gateway: B }, "convA"), "会话覆盖不该被全局改动带偏");
  assert.notEqual(sig, sm.sessionGatewaySignature({ ...settings, conversationModels: { convA: { ...B, apiKey: "other" } } }, "convA"));
});

fs.rmSync(dir, { recursive: true, force: true });
if (fails > 0) {
  console.error(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n会话级模型纯逻辑门禁全绿");
