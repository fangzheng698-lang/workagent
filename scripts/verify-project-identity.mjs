/**
 * 项目身份门禁（AI蜜罐 → AI BAS 串项目事故回归）。
 *
 * 2026-12-10 真实事故：侧栏归属是「AI蜜罐」，模型却跑去了
 * `/Users/qz/Desktop/AI BAS Platform`。根因不是记忆里 BAS 太多，而是：
 *   1. 项目名与 linkedDirs 从未进系统提示（只有不透明 cwd）；
 *   2. createProject 不建 MEMORY.md，旧项目也没有迁移；
 *   3. memory_search 只标 `(coding)`，跨项目事实没来源标签。
 *
 * 本门禁把三处接线都锁死：纯逻辑输出 → 源码接线 → 本机真实项目数据。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
let pass = 0;
const fails = [];
const check = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    fails.push({ name, msg: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
};

/** 项目既有模式：esbuild 打包 TS 到临时 mjs 后真跑。 */
function bundle(relPath, name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-proj-id-"));
  const entry = path.join(tmp, "entry.ts");
  const out = path.join(tmp, `${name}.mjs`);
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, relPath))};`, "utf8");
  execFileSync(
    path.join(ROOT, "node_modules/.bin/esbuild"),
    [entry, "--bundle", "--format=esm", "--platform=node", `--outfile=${out}`, "--log-level=error"],
    { cwd: ROOT },
  );
  return { out, tmp };
}

const pm = bundle("electron/core/project-model.ts", "project-model");
const ms = bundle("electron/plugins/enterprise/memory/memory-search-tool.ts", "memory-search-tool");
const M = await import(pathToFileURL(pm.out).href);
const S = await import(pathToFileURL(ms.out).href);

const strip = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/^\s*\/\/.*$/gm, " ");

const runtime = strip(fs.readFileSync(path.join(ROOT, "electron/pi-runtime.ts"), "utf8"));
const toolSrc = strip(fs.readFileSync(path.join(ROOT, "electron/plugins/enterprise/memory/memory-search-tool.ts"), "utf8"));
const journalSrc = strip(fs.readFileSync(path.join(ROOT, "electron/core/context-journal.ts"), "utf8"));

console.log("\nverify-project-identity");

console.log("\n== 纯逻辑：项目身份是显式数据 ==");

const project = {
  id: "pmxgwur97-80jt",
  name: "AI蜜罐",
  root: "local/_projects/pmxgwur97-80jt",
  linkedDirs: ["/Users/qz/Desktop/AI蜜罐"],
  createdAt: "2026-12-10T02:01:08.734Z",
  updatedAt: "2026-12-10T02:01:08.783Z",
};
const identity = M.projectIdentityOf(project, "/Users/qz/CerebroWorkspace");

await check("projectIdentityOf 带出项目名 / 根目录 / 关联目录", () => {
  assert.ok(identity);
  assert.equal(identity.id, project.id);
  assert.equal(identity.name, "AI蜜罐");
  assert.equal(identity.root, "/Users/qz/CerebroWorkspace/local/_projects/pmxgwur97-80jt");
  assert.deepEqual(identity.linkedDirs, ["/Users/qz/Desktop/AI蜜罐"]);
});

await check("缺根 / 缺工作卷时 fail-closed，不猜项目", () => {
  assert.equal(M.projectIdentityOf({ ...project, root: "" }, "/ws"), null);
  assert.equal(M.projectIdentityOf(project, ""), null);
});

await check("★ 系统提示块含指代规则与来源规则（不许靠记忆猜项目）", () => {
  const prompt = M.projectIdentityPrompt(identity);
  assert.match(prompt, /<cerebro-project name="AI蜜罐" id="pmxgwur97-80jt">/);
  assert.match(prompt, /\/Users\/qz\/Desktop\/AI蜜罐/);
  assert.match(prompt, /用户说「这个项目 \/ 当前项目 \/ 这里」时，优先指上面这个项目/);
  assert.match(prompt, /不要用全局记忆猜成别的项目/);
  assert.match(prompt, /标注为「全局 \/ 其他项目」的条目不代表当前项目/);
  const quoted = M.projectIdentityPrompt({ ...identity, name: 'A"B' });
  assert.match(quoted, /name="A&quot;B"/, "项目名里的引号必须转义，否则破坏提示标签");
});

await check("项目 MEMORY.md 骨架写入项目名与关联目录，且不冒充用户内容", () => {
  const md = M.projectMemoryTemplate(identity);
  assert.match(md, /^# 项目记忆 · AI蜜罐/);
  assert.match(md, /- 当前项目：AI蜜罐（id: pmxgwur97-80jt）/);
  assert.match(md, /- 关联目录（只读参考，读取前走会话外路径审批）：\/Users\/qz\/Desktop\/AI蜜罐/);
  assert.match(md, /以上由 Cortex 自动生成/);
});

console.log("\n== 纯逻辑：memory_search 来源标注与降权 ==");

const ctx = { id: identity.id, name: identity.name, root: identity.root, linkedDirs: identity.linkedDirs };

await check("★ coding 域 BAS 事实标成全局，而不是当前项目", () => {
  const hit = S.classifyMemoryFact(
    { text: "架构缺口：需把渗透智能体接到确定性验证器证据链", domain: "coding", source: "/Users/qz/CerebroWorkspace/local/memory/domains/coding.md" },
    ctx,
  );
  assert.equal(hit.scope, "global");
  assert.equal(hit.label, "全局·coding域");
});

await check("本项目 / 其他项目 / 用户画像 / 语义补充各有标签", () => {
  assert.equal(S.classifyMemoryFact({ text: "a", domain: "project", source: "/ws/local/_projects/pmxgwur97-80jt/MEMORY.md" }, ctx).label, "本项目");
  assert.equal(S.classifyMemoryFact({ text: "b", domain: "project", source: "/ws/local/_projects/other/MEMORY.md" }, ctx).label, "其他项目(other)");
  assert.equal(S.classifyMemoryFact({ text: "c", domain: "user", source: "/ws/local/memory/USER.md" }, ctx).label, "用户画像");
  assert.equal(S.classifyMemoryFact({ text: "d", domain: "provider", source: "provider" }, ctx).label, "语义补充");
});

await check("★ 当前项目排最前，跨项目垫底（同档保持原顺序）", () => {
  const input = [
    { text: "global", scope: "global" },
    { text: "other", scope: "other-project" },
    { text: "mine-1", scope: "current-project" },
    { text: "user", scope: "user-profile" },
    { text: "mine-2", scope: "current-project" },
  ];
  assert.deepEqual(S.rankScopedFacts(input).map((h) => h.text), ["mine-1", "mine-2", "user", "global", "other"]);
});

console.log("\n== 源码接线：三处改动必须真的接上 ==");

await check("★ 系统提示注入项目身份块，并记进 journal", () => {
  const i = runtime.indexOf("pi.on(\"before_agent_start\"");
  assert.ok(i > 0, "找不到 before_agent_start");
  const seg = runtime.slice(i, i + 6000);
  assert.match(seg, /const projectIdentity = this\.projectIdentityContext\(\)/);
  assert.match(seg, /if \(projectIdentity\) \{\s*blocks\.push\(projectIdentityPrompt\(projectIdentity\)\);\s*\}\s*else \{\s*blocks\.push\(noProjectPrompt\(\)\);/);
  assert.match(seg, /JOURNAL_BLOCK_NAMES\.project/);
  assert.match(journalSrc, /project:\s*"project-identity"/);
});

console.log("\n== 纯逻辑：无项目会话身份块 + 项目锚点兜底（2026-12-11 事故回归）==");

await check("★ noProjectPrompt：自由任务模式声明 + 三条约束", () => {
  const p = M.noProjectPrompt();
  assert.match(p, /<cerebro-project-state none>/);
  assert.match(p, /本会话不属于任何项目/);
  assert.match(p, /其他项目的专属事实/);
  assert.match(p, /不要把记忆里出现的其他项目/);
  assert.match(p, /先向用户说明并征得同意/);
});

await check("★ hasProjectAnchor：命中事故真实条目，放过普通事实", () => {
  // 三类锚点各来一条（取自 2026-12-11 迁移前的全局 coding.md）
  assert.ok(M.hasProjectAnchor("当前项目根目录 /Users/qz/Desktop/AI蜜罐（AI蜜罐项目），勿与 AI BAS Platform 混淆。"));
  assert.ok(M.hasProjectAnchor("勿与 AI BAS Platform 混淆"), "「勿与X混淆」必须命中");
  assert.ok(M.hasProjectAnchor("validation_paths（验证路径）属韧性验证层（xx项目）"));
  // 普通事实不能误伤
  assert.ok(!M.hasProjectAnchor("10.2.38.124 仅 22/tcp 开放（OpenSSH 9.6p1 Ubuntu 24.04）"), "端口情报无锚点，不应命中");
  assert.ok(!M.hasProjectAnchor("用户偏好简洁、结构化交付"));
  assert.ok(!M.hasProjectAnchor(""));
});

await check("★ readMemory 渲染层接线：锚点事实挪【其他项目背景】", () => {
  const im = runtime.indexOf("private readMemory()");
  assert.ok(im > 0, "找不到 readMemory");
  const seg = runtime.slice(im, runtime.indexOf("collectMemoryFacts()", im) > 0 ? im + 9000 : im + 9000);
  assert.match(seg, /hasProjectAnchor\(f\.text\)/, "readMemory 没调 hasProjectAnchor");
  assert.match(seg, /【其他项目背景】/, "锚点段没渲染");
  assert.match(seg, /不是当前项目的事实/, "锚点段缺警示语");
});

await check("★ journal 记录无项目块（空档必须可审计）", () => {
  const i = runtime.indexOf("appendInjectionEntry(");
  assert.match(runtime.slice(i, i + 1600), /noProjectPrompt\(\)/, "journal 里无项目会话应记 noProjectPrompt 而不是空串");
});

await check("★ 建项目写 MEMORY.md；旧项目在列表与注入前补迁移", () => {
  const i = runtime.indexOf("createProject(input:");
  assert.ok(i > 0, "找不到 createProject");
  assert.match(runtime.slice(i, i + 2800), /writeProjectMemoryIfMissing\(project\)/);
  assert.ok(/ensureProjectMemoryFiles\(\)/.test(runtime), "没有任何旧项目迁移调用点");
  const ilist = runtime.indexOf("listProjects():");
  assert.match(runtime.slice(ilist, ilist + 500), /ensureProjectMemoryFiles\(\)/);
  const ifacts = runtime.indexOf("private collectMemoryFacts()");
  assert.match(runtime.slice(ifacts, ifacts + 400), /ensureProjectMemoryFiles\(\)/);
  assert.match(runtime, /flag:\s*"wx"/, "迁移写入必须 wx，避免并发互相覆盖");
});

await check("★ memory_search hook 传项目上下文，输出带来源说明", () => {
  assert.match(runtime, /projectContext:\s*\(\)\s*=>\s*rt\.projectIdentityContext\(\)/);
  assert.match(toolSrc, /rankScopedFacts\(factHits\.map/);
  assert.match(toolSrc, /classifyMemoryFact\(h, ctx\)/);
  assert.match(toolSrc, /【长期记忆 · 已标来源】/);
  assert.match(toolSrc, /只有 \[本项目\] 属于当前项目/);
  assert.match(toolSrc, /【历史日记 · 跨会话记录，非当前项目事实】/);
  assert.match(toolSrc, /\[全局\] \/ \[其他项目\] \/ \[用户画像\] 只作历史背景/);
});

console.log("\n== 本机真实项目：旧项目已被迁移 ==");

await check("AI蜜罐项目 MEMORY.md 存在且身份正确", () => {
  const storePath = path.join(os.homedir(), "CerebroWorkspace/local/_projects.json");
  const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const p = store.projects.find((x) => x.name === "AI蜜罐");
  assert.ok(p, "本机项目清单里没有 AI蜜罐（门禁用例需更新）");
  const id2 = M.projectIdentityOf(p, path.join(os.homedir(), "CerebroWorkspace"));
  const md = fs.readFileSync(path.join(os.homedir(), "CerebroWorkspace", p.root, "MEMORY.md"), "utf8");
  assert.match(md, new RegExp(`- 当前项目：${p.name}（id: ${p.id}）`));
  for (const dir of id2.linkedDirs) assert.ok(md.includes(dir), `MEMORY.md 缺关联目录 ${dir}`);
});

fs.rmSync(pm.tmp, { recursive: true, force: true });
fs.rmSync(ms.tmp, { recursive: true, force: true });

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ""}`);
if (fails.length) {
  for (const f of fails) console.log(`FAIL ${f.name}: ${f.msg}`);
  process.exit(1);
}
