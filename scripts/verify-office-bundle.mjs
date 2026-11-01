/**
 * 办公四件套出厂副本 —— 不依赖模型、不起 Electron。
 *
 * 断言三件事：
 *   1. resources/skills 里四件套都在，frontmatter 能解析，且没有同名嵌套副本
 *   2. seedOfficeSkills 缺才补、已有不覆盖、源缺失不抛
 *   3. 启动路径真的调用了补种，打包 extraResources 带上了副本，域索引登记为 office
 */
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const root = path.resolve(import.meta.dirname, "..");
const names = ["pptx", "docx", "xlsx", "pdf"];

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ① 出厂副本 */
for (const name of names) {
  const dir = path.join(root, "resources", "skills", name);
  const skill = path.join(dir, "SKILL.md");
  const raw = readFileSync(skill, "utf8");
  const fm = /^---\nname:\s*(\S+)/.exec(raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  check(`${name} SKILL.md 的 name 与目录一致`, fm?.[1] === name, fm?.[1] ?? "无 frontmatter");
  check(`${name} 没有同名嵌套副本`, !existsSync(path.join(dir, name, "SKILL.md")));
  check(`${name} 带了 scripts/`, existsSync(path.join(dir, "scripts")));
}

/* ② 补种行为：esbuild 后真跑 */
const out = path.join(tmpdir(), `verify-office-bundle-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "electron/cerebro/office-skills.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const mod = await import(`file://${out}?t=${Date.now()}`);
rmSync(out, { force: true });

const work = mkdtempSync(path.join(tmpdir(), "office-seed-"));
const src = path.join(work, "src");
const dest = path.join(work, "dest");
mkdirSync(path.join(src, "pptx"), { recursive: true });
writeFileSync(path.join(src, "pptx", "SKILL.md"), "---\nname: pptx\n---\nbody\n");
mkdirSync(path.join(src, "docx"), { recursive: true });
writeFileSync(path.join(src, "docx", "SKILL.md"), "---\nname: docx\n---\nbody\n");

const first = mod.seedOfficeSkills(dest, src);
check("缺的会补上", first.seeded.includes("pptx") && first.seeded.includes("docx"), first.seeded.join(","));
check("源里没有的记 missing 而不抛", first.missing.includes("xlsx") && first.missing.includes("pdf"), first.missing.join(","));
check("补上的文件真的在", existsSync(path.join(dest, "pptx", "SKILL.md")));

writeFileSync(path.join(dest, "pptx", "SKILL.md"), "user-edited");
const second = mod.seedOfficeSkills(dest, src);
check("已有的不覆盖", second.skipped.includes("pptx") && readFileSync(path.join(dest, "pptx", "SKILL.md"), "utf8") === "user-edited");
rmSync(work, { recursive: true, force: true });

const resolved = mod.resolveBundledOfficeSkillsDir({
  isPackaged: false,
  resourcesPath: "/nope",
  appPath: root,
  cwd: "/nope",
});
check("开发态解析到仓库 resources/skills", resolved === path.join(root, "resources", "skills"), resolved);

/* ③ 接线：剥注释后再匹配，避免被注释里的同名符号骗过 */
const runtime = strip(readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
check("start 调用了 seedOfficeSkills", runtime.includes("seedOfficeSkills("));
check("start 用 resolveBundledOfficeSkillsDir 找副本", runtime.includes("resolveBundledOfficeSkillsDir("));

const index = strip(readFileSync(path.join(root, "electron/cerebro/skill-domain-index.ts"), "utf8"));
for (const name of names) {
  check(`域索引把 ${name} 登记为 office`, new RegExp(`"${name}"\\s*:\\s*"office"`).test(index));
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const extra = pkg.build?.extraResources ?? [];
check(
  "extraResources 带上 resources/skills",
  extra.some((e) => e.from === "resources/skills" && e.to === "skills"),
);

console.log(fails === 0 ? "\n办公四件套出厂副本：通过" : `\n失败 ${fails} 项`);
process.exit(fails === 0 ? 0 : 1);
