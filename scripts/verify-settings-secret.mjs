/**
 * 网关 apiKey 落盘加密门禁（首次安全审计 M5）。
 *
 * 用 esbuild 把 settings-store.ts 打包成临时 mjs 后 import 真源码 ——
 * 验的是实现，不是手抄判据，也不依赖 dist-electron 是否已重编译。
 *
 * 守的契约：
 *   1. 传 cipher 时 gateway.apiKey 落盘为密文（enc:v1: 前缀），不含明文
 *   2. 不传 cipher 时保持明文（测试/无钥匙串环境可用）
 *   3. load 时密文能还原成明文，且返回值与内存使用时一致
 *   4. 旧的明文配置能兼容读入（无 enc: 前缀不当密文解）
 *   5. cipher 解密失败不误清空用户配置
 *   6. 落盘文件权限收紧到 0600
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { fails += 1; console.log(`❌ ${label}\n   ${e.message}`); }
};

const tmp = path.join(os.tmpdir(), `verify-settings-secret-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/core/settings-store.ts"],
  bundle: true, format: "esm", platform: "node", outfile: tmp, logLevel: "silent",
});
const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settings-secret-"));

/**  reversable 测试 cipher（Base64，仅用于验证 seal/unseal 往返） */
const cipher = {
  encrypt: (s) => Buffer.from(`X:${s}`, "utf8").toString("base64"),
  decrypt: (b) => Buffer.from(b, "base64").toString("utf8").slice(2),
};

const GKEY = "sk-ant-api03-SECRETVALUE1234567890";
const gw = { baseUrl: "https://api.example.com", apiKey: GKEY, model: "m", providerId: "openai", api: "openai-completions" };

check("★ 有 cipher 时 apiKey 落盘为密文，磁盘无明文", () => {
  const returned = mod.saveSettings(dir, { ...mod.DEFAULT_SETTINGS, gateway: gw }, cipher);
  assert.equal(returned.gateway.apiKey, GKEY, "返回值须是明文给运行时用");
  const disk = fs.readFileSync(path.join(dir, "cerebro-settings.json"), "utf-8");
  assert.ok(disk.includes("enc:v1:"), "磁盘上应有密文标记");
  assert.ok(!disk.includes(GKEY), `磁盘不得出现明文 key：${disk.slice(0, 200)}`);
});

check("★ load 用同一 cipher 能还原明文", () => {
  const loaded = mod.loadSettings(dir, cipher);
  assert.equal(loaded.gateway?.apiKey, GKEY, "load 后应还原成明文");
});

check("★ 不传 cipher 时保持明文（无钥匙串环境）", () => {
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "settings-plain-"));
  mod.saveSettings(d2, { ...mod.DEFAULT_SETTINGS, gateway: gw });
  const disk = fs.readFileSync(path.join(d2, "cerebro-settings.json"), "utf-8");
  assert.ok(disk.includes(GKEY), "无 cipher 时按原行为落明文");
  assert.ok(!disk.includes("enc:v1:"));
  assert.equal(mod.loadSettings(d2).gateway?.apiKey, GKEY);
});

check("★ 旧明文配置能兼容读入（无 enc: 前缀不当密文）", () => {
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), "settings-legacy-"));
  fs.writeFileSync(path.join(d3, "cerebro-settings.json"), JSON.stringify({ ...mod.DEFAULT_SETTINGS, gateway: gw }));
  assert.equal(mod.loadSettings(d3, cipher).gateway?.apiKey, GKEY);
});

check("★ cipher 解密失败不误清空配置", () => {
  const bad = { encrypt: cipher.encrypt, decrypt: () => { throw new Error("keychain fail"); } };
  const loaded = mod.loadSettings(dir, bad);
  assert.ok(loaded.gateway?.apiKey, "解密失败时不应把 key 变成空串（否则会把配置判为无效丢弃）");
});

check("★ 落盘权限 0600", () => {
  const st = fs.statSync(path.join(dir, "cerebro-settings.json"));
  assert.equal(st.mode & 0o777, 0o600, "含密钥的设置文件权限必须是 0600");
});

fs.rmSync(tmp, { force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
