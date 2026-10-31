/**
 * 专家触发门禁 —— @ 补全、/expert 命令、底座语义。
 *
 * ## 守的契约
 *
 * 三条触发路径（@补全 / /expert 命令 / PlusMenu 已有）都打到同一个
 * applyPreset；专家候选排序在文件之前；底座语义：coding 是根，
 * 非 coding 专家 persona 注入"继承编码底座"声明（主进程 applyPreset）。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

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

/* ══════ 1. /expert 命令分类（esbuild 打包后跑真实函数） ══════ */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "expert-gate-"));
const bundle = path.join(tmp, "slash-commands.mjs");
execFileSync(
  path.resolve("node_modules/.bin/esbuild"),
  [path.resolve("src/slash-commands.ts"), "--bundle", "--format=esm", "--platform=node",
   `--outfile=${bundle}`, "--log-level=error"],
  { stdio: "ignore" },
);
const SC = await import(pathToFileURL(bundle).href);
const { classifySlash } = SC;

const EXPERTS = [
  { id: "coding", name: "Cortex 编码" },
  { id: "solution-expert", name: "方案专家" },
  { id: "bid-expert", name: "投标专家" },
];

check("/expert 无参 → 列出（target=null）", () => {
  const r = classifySlash("/expert", { expertNames: EXPERTS });
  assert.equal(r.kind, "expert");
  assert.equal(r.target, null);
});
check("/expert coding → 回底座", () => {
  const r = classifySlash("/expert coding", { expertNames: EXPERTS });
  assert.equal(r.kind, "expert");
  assert.equal(r.target, "coding");
});
check("/expert 投标 → 中文前缀匹配交给渲染层", () => {
  const r = classifySlash("/expert 投标", { expertNames: EXPERTS });
  assert.equal(r.kind, "expert");
  assert.equal(r.target, "投标");
});
check("专家名不与技能名冲突：/expert 是内置命令不是技能文本", () => {
  const r = classifySlash("/expert", { skillNames: ["expert"] });
  assert.equal(r.kind, "expert");
});

/* ══════ 2. @ 补全候选（源码级：experts 选项与排序） ══════ */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const composer = strip(fs.readFileSync("src/Composer.tsx", "utf-8"));

check("★ @ 候选：专家排在文件之前（expertItems 前置）", () => {
  const at = composer.slice(composer.indexOf('state.prefix === "@"'));
  const expertPos = at.indexOf("expertItems");
  const filePos = at.indexOf("rankFileCandidates");
  assert.ok(expertPos >= 0 && filePos >= 0 && expertPos < filePos, "experts 应先于文件候选");
});
check("★ 专家候选选中即切换（onPickExpert），不插入文本", () => {
  const insertBody = composer.slice(composer.indexOf("const insert = (s: Suggestion)"));
  assert.ok(/if \(s\.expert\) \{\s*onPickExpert\?\.\(s\.value\)/.test(insertBody), "insert 未处理 expert 分支");
});
check("底座标记：coding 专家 hint 带 [底座]", () => {
  const at = composer.slice(composer.indexOf('state.prefix === "@"'));
  assert.ok(at.includes("[底座]"), "@ 候选未标注底座");
});
check("BUILTIN_COMMANDS 含 /expert", () => {
  assert.ok(/name: "expert", hint: "切换专家/.test(composer), "内置命令表缺 expert");
});

/* ══════ 3. 底座语义（主进程 applyPreset 注入） ══════ */
const mainTs = strip(fs.readFileSync("electron/main.ts", "utf-8"));
check("★ applyPreset 注入底座声明（非 coding 专家）", () => {
  assert.ok(/BASE_IDENTITY = preset\.id === "coding"\s*\?\s*""/.test(mainTs), "底座声明未按 id 区分");
  assert.ok(/Cortex 编码底座上的领域专家/.test(mainTs), "底座声明文案缺失");
  assert.ok(/runtime\.setPersona\(preset\.id === "coding" \? preset\.persona : BASE_IDENTITY \+ preset\.persona\)/.test(mainTs),
    "persona 注入未走底座拼接");
});
check("两个专家预设 domains 含 bid+office（继承底座技能面之外的领域）", () => {
  const ss = strip(fs.readFileSync("electron/cerebro/settings-store.ts", "utf-8"));
  assert.ok(ss.includes('id: "solution-expert"') && ss.includes('id: "bid-expert"'), "预设缺失");
  assert.ok(ss.includes('domains: ["bid", "office"]'), "domains 未配置");
});

/* ══════ 4. ChatPage 三路接线 ══════ */
const chat = strip(fs.readFileSync("src/pages/ChatPage.tsx", "utf-8"));
check("send() 与 onCommand 都处理 expert action", () => {
  assert.ok((chat.match(/action\.kind === "expert"/g) ?? []).length >= 2, "expert action 只接了一路");
});
check("resolveExpertSwitch：无参列出/唯一命中切换/多命中提示", () => {
  const body = chat.slice(chat.indexOf("const resolveExpertSwitch"));
  assert.ok(body.includes("可用专家"), "无参未列出");
  assert.ok(body.includes("命中多个专家"), "多命中未提示");
  assert.ok(body.includes("applyPreset"), "命中未走 applyPreset");
});
check("会话徽标常驻可见（@ 或 /expert 可切换 提示）", () => {
  assert.ok(chat.includes("@ 或 /expert 可切换"), "徽标缺切换提示");
});
check("★ / 候选分组：系统命令与技能带 group 标记", () => {
  assert.ok(composer.includes('group: "cmd" as const'), "内置命令未标 cmd 组");
  assert.ok(composer.includes('group: "skill" as const'), "技能未标 skill 组");
  assert.ok(composer.includes('group: "expert" as const'), "专家未标 expert 组");
});
check("★ 分组标题渲染：组界变化时画组头（系统命令/技能/专家）", () => {
  assert.ok(composer.includes("GROUP_LABEL"), "缺 GROUP_LABEL 映射");
  assert.ok(composer.includes("系统命令") && composer.includes('"技能"') || composer.includes('skill: "技能"'), "组名缺失");
  const pop = composer.slice(composer.indexOf("const groupChanged"));
  assert.ok(pop.includes("items[i - 1].group !== s.group"), "组界判定缺失");
  assert.ok(pop.includes("suggest-group"), "组头未渲染");
});

/* ══════ 5. 会话绑定专家（qclaw 会话卡身份） ══════ */
{
  const metaMod = await import(pathToFileURL(path.resolve("dist-electron/../src/session-meta.ts")).href).catch(() => null);
  // session-meta 是 renderer 模块（无构建产物），用 esbuild 现打包
  const mb = path.join(tmp, "session-meta.mjs");
  execFileSync(
    path.resolve("node_modules/.bin/esbuild"),
    [path.resolve("src/session-meta.ts"), "--bundle", "--format=esm", "--platform=node",
     `--outfile=${mb}`, "--log-level=error"],
    { stdio: "ignore" },
  );
  const M = await import(pathToFileURL(mb).href);
  check("★ 普通对话回落 coding 底座", () => {
    assert.equal(M.agentOfConversation(M.EMPTY_META, "conv-1"), "coding");
  });
  check("★ setConversationAgent 记录 / agentOfConversation 读回", () => {
    const m = M.setConversationAgent(M.EMPTY_META, "conv-1", "bid-expert");
    assert.equal(M.agentOfConversation(m, "conv-1"), "bid-expert");
    assert.equal(M.agentOfConversation(m, "conv-2"), "coding", "未绑定的会话仍是底座");
  });
  check("★ 同值幂等（不产生新对象）", () => {
    const m = M.setConversationAgent(M.EMPTY_META, "conv-1", "coding");
    assert.equal(M.setConversationAgent(m, "conv-1", "coding"), m);
  });
  check("★ sanitize 兼容旧 meta（无 agents 字段）", () => {
    // 旧版本 localStorage 里只有 pinned/archived
    const raw = JSON.stringify({ pinned: ["a"], archived: ["b"] });
    const m = M.loadMeta({ getItem: () => raw, setItem: () => {} }, "k");
    assert.deepEqual(m.agents, {});
    assert.equal(M.agentOfConversation(m, "x"), "coding");
  });
  check("★ 会话卡头像位按专家选择（专家→兔子，底座→Cortex）", () => {
    const app = strip(fs.readFileSync("src/App.tsx", "utf-8"));
    const avatarBranch = app.indexOf("recent-agent-avatar");
    assert.ok(avatarBranch > 0, "头像位分支缺失");
    const branch = app.slice(Math.max(0, avatarBranch - 600), avatarBranch + 600);
    assert.ok(branch.includes('aid !== "coding"'), "头像分支未按专家判定");
    assert.ok(branch.includes("<CortexAvatar"), "底座分支不是 Cortex 头像");
    assert.ok(branch.includes("expertBadgeUrl"), "专家分支不是兔子图");
  });
  check("★ 子对话继承专家（ConversationMenu onNewChild + newConversation agentId）", () => {
    const app = strip(fs.readFileSync("src/App.tsx", "utf-8"));
    assert.ok(app.includes("onNewChild"), "菜单缺子对话入口");
    assert.ok(app.includes("新对话（继承本专家）"), "菜单文案缺失");
    assert.ok((app.match(/rt\.newConversation\(undefined, aid\)/g) ?? []).length >= 2, "两处菜单都要接 newConversation(agentId)");
    const rt = strip(fs.readFileSync("src/usePiRuntime.ts", "utf-8"));
    assert.ok(rt.includes("agentId: agentId || undefined"), "pendingNew 未带 agentId");
    assert.ok(rt.includes("intent.agentId"), "send 时未应用继承专家");
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fails === 0 ? "✅ 专家触发门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
