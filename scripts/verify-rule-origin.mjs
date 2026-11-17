/**
 * 审批卡「待确认」+ 独立规则来源窗 —— 源码与纯函数门禁。
 *
 * 用户要求对齐 WorkBuddy 两件事：
 *   1. 多个会话里，需要审批的那条必须在会话行写「待确认」，一眼能认出来。
 *   2. 审批卡点「查看拦截规则」必须开独立窗口，写明规则从哪来，
 *      不能把当前对话整页换成设置。
 *
 * 行为级弹卡归 verify-approval / verify-session-status-e2e。
 * 这里守结构：来源定位函数、IPC、独立窗口入口、设置锚点、侧栏文案。
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function stripComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

let pass = 0, fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error("返回 false");
    pass++;
    console.log(`✅ ${name}`);
  } catch (e) {
    fail++;
    console.log(`❌ ${name} —— ${e.message}`);
  }
}

const app = stripComments(read("src/App.tsx"));
const approval = stripComments(read("src/Approval.tsx"));
const mainTsx = stripComments(read("src/main.tsx"));
const settings = stripComments(read("src/pages/SettingsPage.tsx"));
const css = stripComments(read("src/styles.css"));
const preload = stripComments(read("electron/preload.ts"));
const mainProc = stripComments(read("electron/main.ts"));
const runtime = stripComments(read("electron/pi-runtime.ts"));

const originMod = await import(pathToFileURL(path.join(ROOT, "electron/core/rule-origin.ts")).href);
const {
  explainApprovalOrigin, originFromSecurity, originFromPolicyRule, originFromFallback,
} = originMod;

console.log("── 来源定位 ──");

const ANCHORS = [
  ["命令安全", "command-rules", "安全中心 > 沙箱安全"],
  ["文件安全", "file-rules", "安全中心 > 沙箱安全"],
  ["网络安全", "network-rules", "安全中心 > 沙箱安全"],
  ["删除保护", "delete-protection", "安全中心 > 数据安全"],
  ["批量删除审计", "batch-delete", "安全中心 > 数据安全"],
  ["未匹配删除", "unmatched-delete", "安全中心 > 数据安全"],
  ["模型行为审查", "behavior-review", "安全中心 > AI 安全防护"],
  ["敏感保护", "sensitive-protection", "安全中心 > 数据安全"],
  ["注入防护", "injection-protection", "安全中心 > AI 安全防护"],
  ["沙箱提权", "sandbox-mode", "安全中心 > 沙箱执行"],
];

await check("安全闸 kind 都落到独立锚点，未匹配删除用用户能读懂的名字", () => {
  for (const [kind, anchor, source] of ANCHORS) {
    const o = originFromSecurity(kind, "需要确认");
    assert.equal(o.anchor, anchor, `${kind} 锚点不是 ${anchor}`);
    assert.equal(o.source, source, `${kind} 来源不是 ${source}`);
    assert.equal(o.action, "ask", `${kind} 询问被判成拒绝`);
  }
  const unmatched = originFromSecurity("未匹配删除", "未匹配文件规则，询问");
  assert.equal(unmatched.title, "未匹配文件规则的删除");
  const denied = originFromSecurity("删除保护", "拒绝删除");
  assert.equal(denied.action, "deny");
});

await check("policy-rules.json 的来源写文件名，不假装是设置页开关", () => {
  const bash = originFromPolicyRule("bash(git push:*)", "session");
  assert.match(bash.source, /policy-rules\.json/);
  assert.match(bash.source, /session/);
  assert.equal(bash.anchor, "command-rules");
  assert.equal(bash.spec, "bash(git push:*)");
  assert.equal(originFromPolicyRule("write(src/*)").anchor, "file-rules");
  assert.equal(originFromPolicyRule("fetch(example.com)").anchor, "network-rules");
});

await check("发卡优先级：安全闸 > 规则文件 > 兜底，不能空白", () => {
  const gated = explainApprovalOrigin({
    interceptKind: "未匹配删除",
    interceptReason: "询问",
    matchedRule: "bash(rm:*)",
  });
  assert.equal(gated.title, "未匹配文件规则的删除");
  const ruled = explainApprovalOrigin({ matchedRule: "bash(rm:*)" });
  assert.equal(ruled.spec, "bash(rm:*)");
  assert.match(ruled.source, /policy-rules\.json/);
  const external = originFromFallback({ external: true });
  assert.equal(external.title, "会话外路径访问");
  const plain = explainApprovalOrigin({ tool: "bash" });
  assert.ok(plain.title && plain.source && plain.anchor, "兜底来源缺字段");
});

console.log("── 独立窗口，不整页跳设置 ──");

await check("审批卡点「查看拦截规则」直接落到设置页那一项", () => {
  assert.match(approval, /查看拦截规则/);
  assert.match(approval, /req\.ruleOrigin \?\? explainApprovalOrigin\(req\)/);
  assert.match(approval, /cortex:nav-settings/);
  assert.match(approval, /tab:\s*"安全中心"/);
  assert.match(approval, /anchor:\s*origin\.anchor/);
  assert.ok(!/openRuleOrigin/.test(approval), "审批卡仍停在说明窗，没有进设置");
});

await check("主进程用独立 BrowserWindow 打开规则窗，点来源才回主窗口", () => {
  assert.match(mainProc, /ipcMain\.handle\("cerebro:open-rule-origin"/);
  assert.match(mainProc, /ruleOrigin:\s*"1"/);
  assert.match(mainProc, /title:\s*"拦截规则"/);
  assert.match(mainProc, /width:\s*420/);
  assert.match(mainProc, /ipcMain\.handle\("cerebro:focus-rule-origin"/);
  assert.match(mainProc, /cerebro:focus-rule-origin/);
  assert.match(mainProc, /sender\.close\(\)/);
});

await check("preload 把开窗和回焦都桥出去", () => {
  assert.match(preload, /openRuleOrigin:/);
  assert.match(preload, /cerebro:open-rule-origin/);
  assert.match(preload, /focusRuleOrigin:/);
  assert.match(preload, /onFocusRuleOrigin:/);
});

await check("?ruleOrigin=1 渲染独立窗口，不挂主 App", () => {
  assert.match(mainTsx, /RuleOriginWindow/);
  assert.match(mainTsx, /search\.get\("ruleOrigin"\)/);
  assert.match(mainTsx, /ruleOrigin \?/);
});

await check("规则窗展示规则、原文、来源，来源点击回主窗口", () => {
  const win = stripComments(read("src/RuleOriginWindow.tsx"));
  assert.match(win, />规则</);
  assert.match(win, />原文</);
  assert.match(win, />来源</);
  assert.match(win, /focusRuleOrigin/);
  assert.match(win, /拦截规则/);
});

await check("主进程发卡时带上 ruleOrigin，刷新后还能定位", () => {
  assert.match(runtime, /explainApprovalOrigin\(req\)/);
  assert.match(runtime, /ruleOrigin,/);
  assert.match(runtime, /interceptKind: info\.kind/);
});

console.log("── 设置锚点与侧栏待确认 ──");

await check("设置页每个来源锚点都有 data-rule-anchor，焦点会滚过去并高亮", () => {
  const needed = ["security-center", ...ANCHORS.map(([, anchor]) => anchor)];
  for (const anchor of needed) {
    assert.match(settings, new RegExp(`data-rule-anchor="${anchor}"`), `缺锚点 ${anchor}`);
  }
  assert.match(settings, /focusAnchor/);
  assert.match(settings, /rule-anchor-hit/);
  assert.match(settings, /\.content-page/);
  assert.match(settings, /scroller\.scrollTo/);
  assert.ok(!/scrollIntoView/.test(settings), "设置页滚动容器是 .content-page，scrollIntoView 滚不到");
  const secAt = settings.search(/const sec =/);
  const effectAt = settings.search(/\[focusAnchor, tab, sec\]/);
  assert.ok(secAt > 0 && effectAt > secAt, "sec 在焦点 effect 之后声明，类型检查会报 used before declaration");
});

await check("侧栏确认态是「待确认」文字，不是只靠转圈", () => {
  assert.match(app, /className="recent-pending"/);
  assert.match(app, />待确认</);
  assert.match(app, /tone === "confirming"/);
  assert.match(css, /\.recent-item \.recent-pending\s*\{[^}]*var\(--amber-deep\)/);
  assert.match(css, /\.rule-origin-window\s*\{/);
  assert.match(css, /\.rule-anchor-hit\s*\{/);
});

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
