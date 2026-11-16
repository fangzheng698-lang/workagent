/**
 * 模型窗口规格表：点号版本不能被相邻前缀误配，对不上也不能冒充大窗口。
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "cortex-window-"));
const out = join(dir, "provider.mjs");
await build({
  entryPoints: ["electron/core/custom-provider.ts"],
  outfile: out,
  bundle: true,
  format: "esm",
  platform: "node",
});
const { catalogWindowForModel, resolveContextWindow } = await import(pathToFileURL(out).href);

const cases = [
  ["grok-4.7", 500_000],
  ["baizhi/grok-4.7", 500_000],
  ["grok-4.6", 500_000],
  ["grok-4.5", 500_000],
  ["grok-4.3", 1_000_000],
  ["grok-4.20", 1_000_000],
  ["grok-4.20-0309-reasoning", 1_000_000],
  ["glm-5.3", 1_000_000],
  ["glm-5.3-flash", 1_000_000],
  ["zhipu/glm-5.3", 1_000_000],
  ["glm-5.2", 1_000_000],
  ["glm-5.1", 200_000],
  ["glm-5", 200_000],
  ["glm-5-turbo", 200_000],
  ["glm-4.7", 200_000],
  ["glm-4.5-air", 128_000],
  ["kimi-k3", 1_048_576],
  ["kimi-k3.1-pro", 1_048_576],
  ["kimi-k3.1-pro-highspeed", 1_048_576],
  ["kimi-k2.6", 262_144],
  ["qwen4-max", 1_000_000],
  ["qwen3.8-max", 1_000_000],
  ["qwen3.8-flash", 1_000_000],
  ["qwen3.7-plus", 1_000_000],
  ["qwen3.6-plus", 1_000_000],
  ["qwen3.5-plus", 1_000_000],
  ["qwen3.5-27b", 256_000],
  ["qwen3.5-397b-a17b", 256_000],
  ["claude-opus-5-5", 1_000_000],
  ["claude-sonnet-5-5", 1_000_000],
  ["claude-fable-5-2", 1_000_000],
  ["claude-haiku-5-5", 1_000_000],
  ["claude-sonnet-4-5", 200_000],
  ["deepseek-v4-pro", 1_000_000],
  ["deepseek-flash", 1_000_000],
];
for (const [name, window] of cases) {
  const hit = catalogWindowForModel(name);
  assert.equal(hit?.window, window, `${name} 应是 ${window}，实际 ${hit?.window}`);
  const resolved = resolveContextWindow(name);
  assert.equal(resolved.source, "catalog");
  assert.equal(resolved.window, window);
}
assert.equal(resolveContextWindow("grok-unknown").source, "unknown");
assert.equal(resolveContextWindow("grok-unknown").window, 128_000);
console.log("verify-context-window: ok");
