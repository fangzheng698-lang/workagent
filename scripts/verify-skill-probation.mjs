/**
 * 技能试用期门禁 —— 沉淀 ≠ 生效。
 *
 * 验证四条链路（纯逻辑真跑 + 源码级接线断言）：
 *   1. 标记读写：skill_manage 新建落盘必带 x-cortex-probation，
 *      转正摘除后回到普通技能（幂等、不破坏 frontmatter）。
 *   2. 转正判据：read 命中 ≥2 次转正；1 次不转；过期零命中归档。
 *   3. 常驻目录过滤：试用期技能不进 <available_skills> 目录，但
 *      capability_search 仍能搜到（否则转正机制死锁）。
 *   4. 接线存在：beginSkillSediment 记 newborn、admitSkillWrite 返回
 *      改写、gateSkillWrite 写回 input.content、recordHit 后接
 *      promoteSkillOnHit——源码断言先剥注释再匹配，防"注释里同名恒真"。
 */
import { build } from "esbuild";
import { writeFileSync, rmSync, readFileSync, mkdtempSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";
import * as os from "node:os";
import * as path from "node:path";

const tmp = `/tmp/verify-skill-probation-${Date.now()}.mjs`;
await build({
  entryPoints: ["electron/core/skill-probation.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const prob = await import(`file://${tmp}?t=${Date.now()}`);

const tmp2 = `/tmp/verify-skill-catalog-${Date.now()}.mjs`;
await build({
  entryPoints: ["electron/core/capability-catalog.ts"],
  bundle: true, format: "esm", outfile: tmp2, logLevel: "silent",
});
const cat = await import(`file://${tmp2}?t=${Date.now()}`);
rmSync(tmp, { force: true });
rmSync(tmp2, { force: true });

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── 1. 标记读写 ── */
await test("新建落盘打标：frontmatter 首行注入，幂等", () => {
  const md = ["---", "name: foo", "description: bar", "agent_created: true", "---", "", "# foo"].join("\n");
  const marked = prob.injectProbationMark(md, new Date("2026-11-12T00:00:00Z"));
  assert.match(marked, /^---\nx-cortex-probation: 2026-11-12T00:00:00\.000Z\n/);
  // 幂等：再打一次不重复
  const again = prob.injectProbationMark(marked);
  assert.equal((again.match(/x-cortex-probation/g) ?? []).length, 1);
  // 读回
  const st = prob.readProbationStatus(marked);
  assert.equal(st.probation, true);
  assert.equal(st.since, "2026-11-12T00:00:00.000Z");
  // 摘除后回到原样
  const clean = prob.removeProbationMark(marked);
  assert.equal(clean, md);
  assert.equal(prob.readProbationStatus(clean).probation, false);
});
await test("无 frontmatter / 空输入不崩不标", () => {
  assert.equal(prob.injectProbationMark(""), "");
  assert.equal(prob.injectProbationMark("no frontmatter"), "no frontmatter");
  assert.deepEqual(prob.readProbationStatus("junk"), { probation: false, since: null });
});

/* ── 2. 转正判据 ── */
await test("命中 ≥2 转正；1 次不转", () => {
  assert.equal(prob.shouldPromoteProbation(2), true);
  assert.equal(prob.shouldPromoteProbation(5), true);
  assert.equal(prob.shouldPromoteProbation(1), false);
  assert.equal(prob.shouldPromoteProbation(0), false);
});
await test("过期判据：超 14 天且零命中才过期；命中过就不收", () => {
  const DAY = 86_400_000;
  const now = Date.now();
  assert.equal(prob.probationExpired(new Date(now - 15 * DAY).toISOString(), 0, now), true);
  assert.equal(prob.probationExpired(new Date(now - 13 * DAY).toISOString(), 0, now), false);
  assert.equal(prob.probationExpired(new Date(now - 15 * DAY).toISOString(), 1, now), false);
  assert.equal(prob.probationExpired(null, 0, now), false);
});

/* ── 3. 常驻目录过滤，搜索不丢 ── */
await test("试用期技能不进常驻目录，但 capability_search 仍能命中", () => {
  const skills = [
    { name: "aaa-ready", description: "转正技能浏览器自动化" },
    { name: "bbb-prob", description: "试用期技能浏览器调试", onProbation: true },
  ];
  const { shown } = cat.selectSkillCatalog(skills, []);
  check("常驻目录只含转正技能", shown.length === 1 && shown[0].name === "aaa-ready");
  const rendered = cat.renderSkillCatalog(skills, []);
  check("渲染文本里没有试用期技能", !rendered.includes("bbb-prob"));
  const hits = cat.searchSkills(skills, "浏览器");
  check("capability_search 两类都能搜到", hits.length === 2 && hits.some((h) => h.name === "bbb-prob"));
});

/* ── 4. 源码级接线断言（先剥注释） ── */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(readFileSync("electron/pi-runtime.ts", "utf8"));

await test("beginSkillSediment 记 newborn，prompt 每轮清空", () => {
  check("create 签发许可时记录 newborn", /skillSedimentNewborn\.add\(path\.resolve\(file\)\)/.test(rt));
  check("每轮开始清空 newborn", /skillSedimentNewborn\.clear\(\)/.test(rt));
});
await test("admitSkillWrite 返回改写全文，gateSkillWrite 写回 input.content", () => {
  check("admit 打标并返回 content", /injectProbationMark\(content\)/.test(rt));
  check("gate 把改写写回 input.content（与 path-guard 同机制）", /input\.content = admitted\.content/.test(rt));
});
await test("recordHit 之后必须接 promoteSkillOnHit", () => {
  check("命中即尝试转正", /this\.skillUsage\?\.recordHit\([\s\S]{0,80}?this\.promoteSkillOnHit\(skillName\)/.test(rt));
});
await test("常驻目录入口按盘上标记过滤", () => {
  check("capabilitySkillList 标注 onProbation", /readProbationStatus\(head\)\.probation \? \{ \.\.\.s, onProbation: true \} : s/.test(rt));
});
await test("启动整理含试用期到期归档", () => {
  check("curateSkills 调 probationExpired", /probationExpired\(st\.since/.test(rt));
  check("到期走 archiveSkillDir（可复活不删除）", /const dest = archiveSkillDir\(root, s\.name\)/.test(rt));
});
await test("installSkillFrom 只对对话内沉淀打标，git/市场导入不打", () => {
  check("generated 打标", /req\.source === "generated"\s*\)\s*\{\s*finalMarkdown = injectProbationMark/.test(rt));
});

/* ── 5. 端到端小回路（临时目录真实读写） ── */
await test("真实落盘回路：打标 → 过滤 → 转正 → 可见", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prob-e2e-"));
  const file = path.join(dir, "SKILL.md");
  const md = ["---", "name: loop-demo", "description: 回路验证", "agent_created: true", "---", "", "## 执行步骤", "1. npm test", "2. npm run lint", ""].join("\n");
  writeFileSync(file, prob.injectProbationMark(md), "utf-8");
  const onDisk = readFileSync(file, "utf-8");
  check("盘上带标记 → 常驻目录不可见", cat.selectSkillCatalog([{ name: "loop-demo", description: "回路验证", onProbation: prob.readProbationStatus(onDisk).probation }], []).shown.length === 0);
  // 命中 2 次 → 转正
  check("2 次命中触发转正", prob.shouldPromoteProbation(2) === true);
  writeFileSync(file, prob.removeProbationMark(onDisk), "utf-8");
  const promoted = readFileSync(file, "utf-8");
  check("转正后盘上无标记 → 常驻目录可见", prob.readProbationStatus(promoted).probation === false);
  rmSync(dir, { recursive: true, force: true });
});

const summary = `技能试用期门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`;
console.log(`\n${summary}`);
process.exit(fails === 0 ? 0 : 1);
