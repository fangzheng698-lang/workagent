/**
 * 技能域标注建议（**只读，不改任何文件**）。
 *
 * ## 为什么先出建议而不是直接批量写 frontmatter
 *
 * 域标注错了的代价是"技能在需要它的时候消失"，而且**不报错** ——
 * 用户在渗透任务里找不到 `security-audit`，只会以为技能坏了。
 * 所以推断结果必须可审阅：本脚本只打印一份带依据的清单，
 * 由人（或另一个脚本）确认后再写入 `domain:` 字段。
 *
 * 用法：
 *   node scripts/audit-skill-domains.mjs            # 打印建议表
 *   node scripts/audit-skill-domains.mjs --json     # 机器可读
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inferSkillDomain, readSkillDomainTag, SKILL_DOMAIN_LABELS } from "../dist-electron/cerebro/skill-domains.js";

const asJson = process.argv.includes("--json");

const roots = [
  { dir: path.join(os.homedir(), ".agents", "skills"), label: "全局用户技能" },
  { dir: path.join(os.homedir(), "Library", "Application Support", "cortex", "agent", "skills"), label: "Cortex 自建技能" },
];

const rows = [];
for (const { dir, label } of roots) {
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const head = fs.readFileSync(file, "utf-8").slice(0, 2048);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head.replace(/^\uFEFF/, ""));
    const descLine = fm ? (/^\s*description\s*:\s*(.+)$/m.exec(fm[1])?.[1] ?? "") : "";
    const tagged = readSkillDomainTag(file);
    const suggested = inferSkillDomain(name, descLine);
    rows.push({
      name,
      source: label,
      file,
      tagged: tagged ?? "",
      suggested,
      agree: tagged ? tagged === suggested : null,
      desc: descLine.slice(0, 90),
    });
  }
}

const pending = rows.filter((r) => !r.tagged);

if (asJson) {
  console.log(JSON.stringify({ total: rows.length, pending: pending.length, rows }, null, 2));
  process.exit(0);
}

console.log(`技能总数 ${rows.length}，已标域 ${rows.length - pending.length}，待标注 ${pending.length}`);
console.log("");

const byDomain = new Map();
for (const r of rows) {
  const d = r.tagged || r.suggested;
  if (!byDomain.has(d)) byDomain.set(d, []);
  byDomain.get(d).push(r);
}

for (const { id, label } of SKILL_DOMAIN_LABELS) {
  const list = byDomain.get(id);
  if (!list || list.length === 0) continue;
  console.log(`## ${label}（${id}）— ${list.length} 个`);
  for (const r of list) {
    const mark = r.tagged ? "已标" : "建议";
    console.log(`  [${mark}] ${r.name}${r.tagged && r.agree === false ? `  ⚠ 已标 ${r.tagged} 与建议 ${r.suggested} 不一致` : ""}`);
  }
  console.log("");
}

const other = [...byDomain.keys()].filter((d) => !SKILL_DOMAIN_LABELS.some((l) => l.id === d));
if (other.length) {
  console.log(`## 未知域（需人工处理）`);
  for (const d of other) {
    for (const r of byDomain.get(d)) console.log(`  ${r.name} → ${d}`);
  }
  console.log("");
}

console.log("提示：确认建议后，在对应 SKILL.md 的 frontmatter 里加一行 `domain: <域>`；");
console.log("      未标域的技能按 general 处理（恒保留），所以不标注也不会被误砍。");
