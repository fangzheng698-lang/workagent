/**
 * 外部插件导入 —— 只抽技能，不执行对方运行时。
 */
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(tmpdir(), `verify-plugin-adapt-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "electron/core/plugin-manifest.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const pm = await import(`file://${out}?t=${Date.now()}`);
rmSync(out, { force: true });

const work = mkdtempSync(path.join(tmpdir(), "foreign-plugin-"));
const repo = path.join(work, "repo");
mkdirSync(path.join(repo, "skills", "debug-loop", "scripts"), { recursive: true });
writeFileSync(path.join(repo, "skills", "debug-loop", "SKILL.md"), "---\nname: debug-loop\ndescription: Diagnose a failing test\n---\nbody\n");
writeFileSync(path.join(repo, "skills", "debug-loop", "scripts", "run.sh"), "echo hi\n");
mkdirSync(path.join(repo, "lib"), { recursive: true });
writeFileSync(path.join(repo, "lib", "index.js"), "exports.setup = () => { throw new Error('must not run') }\n");
writeFileSync(path.join(repo, "cordis.patch.yml"), "patch: true\n");
writeFileSync(path.join(repo, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "./cordis.patch.yml" } } }));

const report = pm.adaptForeignPluginRepo(repo, "debug-pack");
assert.equal(report.adapted, true);
assert.equal(report.skills.length, 1);
assert.equal(report.skills[0].domain, "coding");
assert.ok(report.skipped.some((s) => s.includes("lib/index.js")));
assert.ok(report.skipped.some((s) => s.includes("cordis.patch.yml")));
assert.ok(report.skipped.some((s) => s.includes("dsh")));

const written = JSON.parse(readFileSync(path.join(repo, "plugin.json"), "utf8"));
assert.equal(written.id, "debug-pack");
assert.deepEqual(written.skills, [{ dir: "skills/debug-loop", domain: "coding" }]);
assert.equal(written.mcp, undefined);
assert.equal(written.hooks, undefined);

const loaded = pm.loadPlugin(repo);
assert.equal(loaded.ok, true, JSON.stringify(loaded.issues ?? loaded));
assert.equal(loaded.skillDirs.length, 1);

const again = pm.adaptForeignPluginRepo(repo, "debug-pack");
assert.equal(again.adapted, false, "已有清单不得再改写");
assert.equal(JSON.parse(readFileSync(path.join(repo, "plugin.json"), "utf8")).id, "debug-pack");

const runtime = readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/.*$/gm, " ");
assert.match(runtime, /adaptForeignPluginRepo\(/);
assert.doesNotMatch(runtime, /import\(.*lib\/index/);

rmSync(work, { recursive: true, force: true });
console.log("外部插件导入：通过");
