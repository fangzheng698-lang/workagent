/**
 * 工程纪律四件套 —— 不依赖模型、不起 Electron。
 *
 * 断言：
 *   1. 出厂副本在 resources/skills，name 与目录一致，domain: coding
 *   2. tdd 不调用未安装的 codebase-design；grill-me 不进模型提示
 *   3. seedEngineeringSkills 缺才补、已有不覆盖、源缺失不抛
 *   4. 启动路径真的补种；域过滤吃的是合并后的列表，不是 base.skills
 *   5. 域索引把四件套登记为 coding，过滤时投标域看不到它们
 */
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const root = path.resolve(import.meta.dirname, "..");
const names = ["diagnosing-bugs", "tdd", "grilling", "grill-me"];

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

function frontmatter(raw) {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  return fm ? fm[1] : "";
}

/* ① 出厂副本 */
for (const name of names) {
  const dir = path.join(root, "resources", "skills", name);
  const skill = path.join(dir, "SKILL.md");
  const raw = readFileSync(skill, "utf8");
  const fm = frontmatter(raw);
  const got = /^name:\s*(\S+)/m.exec(fm)?.[1];
  check(`${name} SKILL.md 的 name 与目录一致`, got === name, got ?? "无 frontmatter");
  check(`${name} 标了 domain: coding`, /^domain:\s*coding\s*$/m.test(fm));
  check(`${name} 没有同名嵌套副本`, !existsSync(path.join(dir, name, "SKILL.md")));
}

const tdd = readFileSync(path.join(root, "resources/skills/tdd/SKILL.md"), "utf8");
check("tdd 不调用 codebase-design 技能", !/call the skill tool with ["']codebase-design["']/i.test(tdd));
check("tdd 明确说 codebase-design 没装", /not installed here/i.test(tdd));
check("tdd 带了 tests.md 和 mocking.md", existsSync(path.join(root, "resources/skills/tdd/tests.md")) && existsSync(path.join(root, "resources/skills/tdd/mocking.md")));

const grillMe = frontmatter(readFileSync(path.join(root, "resources/skills/grill-me/SKILL.md"), "utf8"));
check("grill-me 关闭模型自动调用", /^disable-model-invocation:\s*true\s*$/m.test(grillMe));
const grilling = frontmatter(readFileSync(path.join(root, "resources/skills/grilling/SKILL.md"), "utf8"));
check("grilling 仍可被模型调用", !/^disable-model-invocation:\s*true\s*$/m.test(grilling));
check("诊断环带了反馈环脚本", existsSync(path.join(root, "resources/skills/diagnosing-bugs/scripts/hitl-loop.template.sh")));

/* ② 补种行为 */
const out = path.join(tmpdir(), `verify-eng-skills-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "electron/core/office-skills.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const mod = await import(`file://${out}?t=${Date.now()}`);
rmSync(out, { force: true });

assert.deepEqual([...mod.ENGINEERING_SKILL_NAMES], names);

const work = mkdtempSync(path.join(tmpdir(), "eng-seed-"));
const src = path.join(work, "src");
const dest = path.join(work, "dest");
for (const name of ["diagnosing-bugs", "tdd"]) {
  mkdirSync(path.join(src, name), { recursive: true });
  writeFileSync(path.join(src, name, "SKILL.md"), `---\nname: ${name}\n---\nbody\n`);
}
const first = mod.seedEngineeringSkills(dest, src);
check("缺的会补上", first.seeded.includes("diagnosing-bugs") && first.seeded.includes("tdd"), first.seeded.join(","));
check("源里没有的记 missing 而不抛", first.missing.includes("grilling") && first.missing.includes("grill-me"), first.missing.join(","));
check("补上的文件真的在", existsSync(path.join(dest, "tdd", "SKILL.md")));

writeFileSync(path.join(dest, "tdd", "SKILL.md"), "user-edited");
const second = mod.seedEngineeringSkills(dest, src);
check(
  "已有的不覆盖",
  second.skipped.includes("tdd") && readFileSync(path.join(dest, "tdd", "SKILL.md"), "utf8") === "user-edited",
);
rmSync(work, { recursive: true, force: true });

/* ③ 接线：剥注释后再匹配 */
const runtime = strip(readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
check("start 调用了 seedEngineeringSkills", runtime.includes("seedEngineeringSkills("));
check("过滤吃的是 merged，不是 base.skills", /filterSkillsByDomain\(\s*merged\s*,/.test(runtime));
check("过滤不再把插件技能丢在域过滤之外", !/filterSkillsByDomain\(\s*base\.skills\s*,/.test(runtime));

const index = strip(readFileSync(path.join(root, "electron/core/skill-domain-index.ts"), "utf8"));
for (const name of names) {
  check(`域索引把 ${name} 登记为 coding`, new RegExp(`"${name}"\\s*:\\s*"coding"`).test(index));
}

/* ④ 真过滤：编码域留、投标域砍。标签被剥掉时靠索引，不能掉进 general */
const domainOut = path.join(tmpdir(), `verify-eng-domains-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "electron/core/skill-domains.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: domainOut,
  logLevel: "silent",
});
const domains = await import(`file://${domainOut}?t=${Date.now()}`);
rmSync(domainOut, { force: true });

const indexOut = path.join(tmpdir(), `verify-eng-index-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "electron/core/skill-domain-index.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: indexOut,
  logLevel: "silent",
});
const indexMod = await import(`file://${indexOut}?t=${Date.now()}`);
rmSync(indexOut, { force: true });
const domainIndex = indexMod.DEFAULT_SKILL_DOMAIN_INDEX;
check("域索引模块导出了默认表", domainIndex && typeof domainIndex === "object" && domainIndex.tdd === "coding");

/* 过滤结果为空会 fail-open 把全量放回。测试集里必须留一件该域技能，否则看不出「被砍」。 */
const anchor = { name: "pdf", filePath: path.join(root, "resources", "skills", "pdf", "SKILL.md") };
const skills = [
  anchor,
  ...names.map((name) => ({
    name,
    filePath: path.join(root, "resources", "skills", name, "SKILL.md"),
  })),
];
const untagged = [anchor, ...names.map((name) => ({ name, filePath: "" }))];

const coding = domains.filterSkillsByDomain(skills, ["coding"], domainIndex);
check(
  "编码域四件套全留",
  names.every((n) => coding.skills.some((s) => s.name === n)) && !coding.failOpen,
  `kept=${coding.kept} failOpen=${coding.failOpen} dropped=${coding.dropped.join(",")}`,
);

const bid = domains.filterSkillsByDomain(skills, ["bid", "office"], domainIndex);
check(
  "投标/办公域看不到工程四件套",
  !bid.failOpen &&
    bid.skills.some((s) => s.name === "pdf") &&
    names.every((n) => bid.dropped.some((d) => d.startsWith(`${n}(`))) &&
    names.every((n) => !bid.skills.some((s) => s.name === n)),
  `kept=${bid.kept} failOpen=${bid.failOpen} dropped=${bid.dropped.join(",")}`,
);

const fallback = domains.filterSkillsByDomain(untagged, ["bid", "office"], domainIndex);
check(
  "没标签时索引仍把它们挡在投标域外",
  !fallback.failOpen && names.every((n) => fallback.dropped.some((d) => d.startsWith(`${n}(coding)`))),
  `failOpen=${fallback.failOpen} dropped=${fallback.dropped.join(",")}`,
);

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const extra = pkg.build?.extraResources ?? [];
check(
  "extraResources 仍带上 resources/skills",
  extra.some((e) => e.from === "resources/skills" && e.to === "skills"),
);

console.log(fails === 0 ? "\n工程纪律四件套：通过" : `\n失败 ${fails} 项`);
process.exit(fails === 0 ? 0 : 1);
