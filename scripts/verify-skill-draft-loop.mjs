/**
 * 技能草案闭环门禁 —— "从经验里长出来"的最后一截守卫。
 *
 * ## 守的链路
 *
 *   回合收尾 noteSkillDraft()
 *     → decideSkillDraft（≥2 实步骤 + 重复成功/被纠正才产草案）
 *     → skillWriteApproval 缺省/开 → 发卡等确认；显式关 → 直接装（仍过审查）
 *     → confirmSkillDraft：update 走 installSkillFrom 审查，create 写骨架
 *     → UI 收 skill-draft 事件渲染卡，confirmSkillDraft 回传后反馈
 *
 * ## 为什么要有这个门禁
 *
 * 各环节都有独立单测，但**链路顺序**没有：发卡但 UI 不消费、确认但
 * 不落盘、拒绝后草案残留（下一轮重复弹卡）—— 都是纯单测全绿也发生
 * 不了却被漏掉的断点。这里按"事件有发出方也有消费方、确认有 IPC
 * 有落点"锁整条链。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import * as os from "node:os";

const ROOT = process.cwd();
let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(fs.readFileSync(path.join(ROOT, "electron/pi-runtime.ts"), "utf-8"));
const upr = strip(fs.readFileSync(path.join(ROOT, "src/usePiRuntime.ts"), "utf-8"));
const chat = strip(fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8"));
const preload = strip(fs.readFileSync(path.join(ROOT, "electron/preload.ts"), "utf-8"));
const main = strip(fs.readFileSync(path.join(ROOT, "electron/main.ts"), "utf-8"));
const settingsStore = strip(fs.readFileSync(path.join(ROOT, "electron/cerebro/settings-store.ts"), "utf-8"));
const settingsPage = strip(fs.readFileSync(path.join(ROOT, "src/pages/SettingsPage.tsx"), "utf-8"));

/* ══════ 1. 发出方（主进程） ══════ */

check("回合收尾真的调 decideSkillDraft（不是死代码）", () => {
  assert.ok(/decideSkillDraft\(\{/.test(rt), "pi-runtime 未调用 decideSkillDraft");
  assert.ok(/this\.pendingSkillDraft = decision\.draft/.test(rt), "草案未暂存");
});
check("缺省/开 → 发卡；显式关 → 直接装（两条路都在）", () => {
  assert.ok(/skillDraftNeedsCard\(this\.opts\.skillWriteApproval\)/.test(rt), "未按审批开关分流");
  assert.ok(/emit\(\{ type: "skill-draft"/.test(rt), "未发 skill-draft 事件");
  assert.ok(/confirmSkillDraft\(true\)/.test(rt), "审批关时未直接确认安装");
  assert.ok(/skillWriteApproval: settings\.skillWriteApproval !== false/.test(main),
    "启动时缺省必须按开处理");
});
check("列表不展示 .installing- 残留，删除把卡片文件路径传下去", () => {
  assert.ok(/isInstallLeftover\(path\.basename\(path\.dirname\(s\.filePath/.test(rt),
    "listSkills 未滤掉安装残留");
  assert.ok(/uninstallSkill\(name: string, file\?: string\)/.test(rt), "卸载未接收文件路径");
  assert.ok(/rt\.uninstallSkill\(skill\.name, skill\.file\)/.test(
    strip(fs.readFileSync(path.join(ROOT, "src/pages/ExpertsPage.tsx"), "utf-8")),
  ), "技能页删除没把文件路径传下去");
});
check("update 草案必须再过安装审查（不能直接覆盖）", () => {
  assert.ok(/pendingInstall: \{ name: draft\.name, markdown: draft\.markdown \}/.test(rt),
    "update 未返回 pendingInstall");
});

/* ══════ 2. IPC 边界（preload → main → runtime） ══════ */

check("默认开，且设置页能关掉", () => {
  assert.ok(/skillWriteApproval: true/.test(settingsStore), "默认值不是开");
  assert.ok(/skillWriteApproval: \(payload: \{ enabled: boolean \}\)/.test(preload), "preload 未暴露开关");
  assert.ok(/cerebro:skill:approval/.test(main), "main 未落盘审批开关");
  assert.ok(/setSkillWriteApproval\(enabled: boolean\)/.test(rt), "运行时不能即时切换");
  assert.ok(/技能沉淀需确认/.test(settingsPage), "设置页没有确认开关");
  assert.ok(/rt\.setSkillWriteApproval\(\{ enabled: next \}\)/.test(settingsPage),
    "设置页开关没有接到即时生效的入口");
});
check("preload 暴露 confirmSkillDraft", () => {
  assert.ok(/confirmSkillDraft: \(confirmed: boolean\)/.test(preload), "preload 未暴露");
});
check("main 转发到 runtime.confirmSkillDraft", () => {
  assert.ok(/runtime\.confirmSkillDraft\(confirmed === true\)/.test(main), "main 未转发");
});
check("UI 订阅 skill-draft 事件", () => {
  assert.ok(/case "skill-draft":/.test(upr), "usePiRuntime 未消费事件");
});

/* ══════ 3. 消费方（UI 渲染卡 + 确认回传） ══════ */

check("ChatPage 渲染 SkillDraftCard", () => {
  assert.ok(/<SkillDraftCard/.test(chat), "未渲染确认卡");
});
check("确认/拒绝都回传 confirmSkillDraft", () => {
  assert.ok(/onConfirm=\{\(confirmed\) => void rt\.confirmSkillDraft\(confirmed\)\}/.test(chat),
    "确认回调未接线");
});

/* ══════ 4. 纯函数行为（真实模块，esbuild 打包后跑） ══════ */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-skilldraft-"));
const bundle = path.join(tmp, "skill-draft.mjs");
execFileSync(
  path.join(ROOT, "node_modules/.bin/esbuild"),
  [path.join(ROOT, "electron/cerebro/skill-draft.ts"), "--bundle", "--format=esm", "--platform=node",
   `--outfile=${bundle}`, "--log-level=error"],
  { cwd: ROOT },
);
const SD = await import(pathToFileURL(bundle).href);

const installerBundle = path.join(tmp, "skill-installer.mjs");
execFileSync(
  path.join(ROOT, "node_modules/.bin/esbuild"),
  [path.join(ROOT, "electron/cerebro/skill-installer.ts"), "--bundle", "--format=esm", "--platform=node",
   `--outfile=${installerBundle}`, "--log-level=error"],
  { cwd: ROOT },
);
const SI = await import(pathToFileURL(installerBundle).href);

check("装到一半的目录按 frontmatter 名字也能删掉", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-uninstall-"));
  const leftover = path.join(root, "proc-d25eae53.installing-36296");
  fs.mkdirSync(leftover);
  fs.writeFileSync(path.join(leftover, "SKILL.md"), "---\nname: proc-d25eae53\ndescription: 只回两个字：收到\n---\n");
  const dirs = SI.skillDirsForUninstall(root, "proc-d25eae53");
  assert.deepEqual(dirs, [path.resolve(leftover)]);
  fs.rmSync(root, { recursive: true, force: true });
});
check("启动清扫只删 .installing- 残留，不动正式技能", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-sweep-"));
  fs.mkdirSync(path.join(root, "docx"));
  fs.writeFileSync(path.join(root, "docx", "SKILL.md"), "---\nname: docx\n---\n");
  fs.mkdirSync(path.join(root, "proc-abc.installing-9"));
  const gone = SI.sweepInstallLeftovers(root);
  assert.deepEqual(gone, ["proc-abc.installing-9"]);
  assert.equal(fs.existsSync(path.join(root, "docx", "SKILL.md")), true);
  fs.rmSync(root, { recursive: true, force: true });
});

check("探针回复和打开文件夹不产草案（不会落成 proc- 卡片）", () => {
  for (const task of ["只回两个字：收到", "打开下载文件夹"]) {
    const r = SD.decideSkillDraft({
      task,
      steps: ["bash echo hi", "bash ls"],
      priorSuccesses: 3, corrected: false, existing: [],
    });
    assert.equal(r.ok, false, task);
    assert.equal(r.reason, "not-reusable");
  }
});
check("明确说每次打开的，仍可沉淀", () => {
  const r = SD.decideSkillDraft({
    task: "每次打开下载文件夹",
    steps: ["bash open ~/Downloads", "bash ls ~/Downloads"],
    priorSuccesses: 2, corrected: false, existing: [],
  });
  assert.equal(r.ok, true);
});
check("一次性交付不产草案（confirm 不会把散装活变技能）", () => {
  const r = SD.decideSkillDraft({
    task: "输出一份周报到我桌面",
    steps: ["bash npm run report", "bash cp report.md ~/Desktop"],
    priorSuccesses: 3, corrected: false, existing: [],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "one-shot-delivery");
});
check("首次成功不产草案", () => {
  const r = SD.decideSkillDraft({
    task: "修 build 报错",
    steps: ["bash npm run build", "edit tsconfig.json"],
    priorSuccesses: 0, corrected: false, existing: [],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "first-success");
});
check("只重复一次还不出卡", () => {
  const r = SD.decideSkillDraft({
    task: "修 build 报错",
    steps: ["bash npm run build", "edit tsconfig.json"],
    priorSuccesses: 1, corrected: false, existing: [],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not-stable");
});
check("同一套步骤稳定两次后才产 create 草案", () => {
  const r = SD.decideSkillDraft({
    task: "修 build 报错",
    steps: ["bash npm run build", "edit tsconfig.json", "bash npm run build"],
    priorSuccesses: 2, corrected: false, existing: [],
  });
  assert.ok(r.ok);
  assert.equal(r.draft.action, "create");
  assert.equal(r.draft.reason, "repeat-success");
});
check("已有同类技能产 update 草案（不新建冗余）", () => {
  /**
   * 技能目录名只能是小写/数字/连字符（Pi 的加载约束），真实场景里
   * "同名"是技能 description 覆盖任务描述。用 ASCII 技能名 +
   * description 含任务关键词，走 findUmbrella 的双向包含判定。
   */
  const r = SD.decideSkillDraft({
    task: "fix the build error",
    steps: ["bash npm run build", "edit tsconfig.json"],
    priorSuccesses: 2, corrected: false,
    existing: [{ name: "fix-build-error", description: "fix the build error in tsconfig" }],
  });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.draft.action, "update");
  assert.equal(r.draft.targetName, "fix-build-error");
});
check("中文任务无同名技能 → 稳定哈希名（同任务同名字）", () => {
  const a = SD.decideSkillDraft({
    task: "整理项目周报",
    steps: ["bash npm run report", "bash cp report.md out/"],
    priorSuccesses: 2, corrected: false, existing: [],
  });
  const b = SD.decideSkillDraft({
    task: "整理项目周报",
    steps: ["bash npm run report", "bash cp report.md out/"],
    priorSuccesses: 2, corrected: false, existing: [],
  });
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  assert.equal(a.draft.name, b.draft.name, "同任务两次草案必须同名（哈希稳定）");
});
check("notice 缺步骤不发卡", () => {
  assert.equal(SD.skillDraftNotice({ action: "create", name: "x", reason: "repeat-success", markdown: "# x" }), null);
});
check("拒绝即丢弃：confirm(false) 不写入", () => {
  const r = SD.interpretSkillDraftConfirm(false, { ok: true, file: "/tmp/x" });
  assert.equal(r.status, "discarded");
});
check("update 确认后仍走 needs-review（不假称已安装）", () => {
  const r = SD.interpretSkillDraftConfirm(true, {
    ok: false, error: "已有技能", pendingInstall: { name: "x", markdown: "---\nname: x\ndescription: d\n---\nbody" },
  });
  assert.equal(r.status, "needs-review");
});
check("缺省和开着必须发卡，只有显式关才直接装", () => {
  assert.equal(SD.skillDraftNeedsCard(true), true);
  assert.equal(SD.skillDraftNeedsCard(undefined), true);
  assert.equal(SD.skillDraftNeedsCard(false), false);
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fails === 0 ? "✅ 技能草案闭环门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
