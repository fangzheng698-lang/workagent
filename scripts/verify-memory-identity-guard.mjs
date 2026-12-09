/**
 * 用户画像身份固化防护门禁。
 *
 * 用户 2026-11-17 在销售场景里说过自己是长亭科技销售，被萃取成 USER.md
 * 的「用户是长亭科技销售，主攻能源行业客户」，之后每轮原样注入 system，
 * 把一次性场景固化成了人设。身份/职业属于会变化的场景信息，不该进稳定偏好层。
 *
 * 四层覆盖：萃取提示词 → 纯逻辑 → system 注入 → 本机真实记忆与索引。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const mod = await import(pathToFileURL(path.join(ROOT, "dist-electron/memory-ops.js")).href);

let pass = 0;
const test = async (name, fn) => {
  await fn();
  pass++;
  console.log(`  PASS ${name}`);
};

console.log("verify-memory-identity-guard");

await test("萃取提示词把身份标签排除在 user 层之外", () => {
  const p = mod.buildExtractPrompt({
    transcript: "user: 我是长亭科技销售，主攻能源行业客户",
    semantic: "",
    user: "- 用户是长亭科技销售，主攻能源行业客户。",
  });
  assert.match(p, /身份.*公司.*行业.*标签.*一律不写 user/);
  assert.match(p, /会随工作变动失效/);
  assert.match(p, /曾以.+身份讨论/);
});

await test("萃取提示词提供 DELETE user 出口与过期身份清理规则", () => {
  const p = mod.buildExtractPrompt({ transcript: "user: 我已经不在那家公司了", user: "- 用户是长亭科技销售。" });
  assert.match(p, /DELETE user: <序号>/);
  assert.match(p, /USER\.md 里的身份类断言若被本轮证明只是场景或已过期/);
});

await test("DELETE user 真的能按序号删掉用户层条目", () => {
  const current = "# 用户偏好\n- 结论先行\n- 用户是长亭科技销售，主攻能源行业客户。\n";
  const ops = mod.parseMemoryDiff("DELETE user: 1");
  assert.equal(ops.length, 1);
  assert.equal(ops[0].layer, "user");
  const res = mod.applyMemoryOps(current, ops, "user");
  assert.equal(res.applied.length, 1);
  assert.ok(!res.text.includes("长亭"));
  assert.ok(res.text.includes("结论先行"));
});

await test("组合上下文标题不再把稳定偏好叫作身份画像", () => {
  const ctx = mod.composeMemoryContext({ user: "- 结论先行", semantic: "- 构建用 npm run build" });
  assert.match(ctx, /## 用户偏好与硬性要求（稳定项，非身份标签）/);
  assert.ok(!ctx.includes("## 用户画像"));
});

await test("system 注入块声明用户层不是身份标签", () => {
  const src = fs.readFileSync(path.join(ROOT, "electron/pi-runtime.ts"), "utf8");
  assert.match(src, /<cerebro-user-profile>/);
  assert.match(src, /不是身份标签/);
  assert.match(src, /一次性的职业\/公司\/场景描述不作为固定画像/);
});

await test("本机 USER.md 不含固定身份断言，长亭事实带日期与历史标记", () => {
  const p = path.join(os.homedir(), "CerebroWorkspace/local/memory/USER.md");
  const text = fs.readFileSync(p, "utf8");
  assert.ok(!/用户是.{0,12}(销售|经理|工程师|总监)/.test(text), `仍有身份断言: ${text}`);
  if (text.includes("长亭")) {
    assert.match(text, /2026-\d\d-\d\d/);
    assert.match(text, /曾/);
    assert.match(text, /非固定身份|历史场景/);
  }
});

await test("recall 索引里的长亭事实已改写成带日期场景", () => {
  const dir = path.join(os.homedir(), "CerebroWorkspace/local/memory");
  const py = [
    "import sqlite3,json,sys",
    "c=sqlite3.connect(sys.argv[1])",
    "rows=c.execute(\"select fingerprint,text,domain from facts where text like '%长亭%' or text like '%销售%'\").fetchall()",
    "print(json.dumps(rows,ensure_ascii=False))",
  ].join("\n");
  const rows = JSON.parse(execFileSync("python3", ["-c", py, path.join(dir, "recall-index.db")], { encoding: "utf8" }));
  for (const [fp, text, domain] of rows) {
    assert.equal(domain, "user");
    assert.match(text, /2026-\d\d-\d\d/);
    assert.match(text, /曾/);
    assert.match(text, /非固定身份|历史场景/);
    assert.ok(!/用户是.{0,12}(销售|经理|工程师|总监)/.test(text));
    assert.equal(fp.length, 16);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, ".meta.json"), "utf8"));
  assert.ok(Object.prototype.hasOwnProperty.call(meta.facts, rows[0][0]), "时间索引未同步新指纹");
});

console.log(`  ${pass} checks passed`);
