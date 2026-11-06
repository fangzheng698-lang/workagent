/**
 * 项目分组门禁（Project）。
 *
 * ## 守的是什么缺陷
 *
 * 2026-10-26 之前 Cortex 只有一层平铺的会话列表：租户下所有
 * `_conversations/*` 混在一起，侧栏截断到 30 条。真实使用中立刻失效 ——
 * `task-1792627267313` 这种 id 不传达任何信息，同一件事的多个会话
 * 被打散且**彼此不知道对方存在**（各自从零交代背景）。
 *
 * 修法是引入「项目 = 工作区里的一个目录 + 一份跨会话共享记忆」。
 * 本门禁锁死三件事：
 *
 *   1. 分组判据是**路径**而不是查表（用户在 Finder 里挪目录，分组跟着变）
 *   2. 项目根必须落在工作卷内（绑外部目录 = 绕开会话隔离）
 *   3. 项目记忆真的接进了注入链（否则「持续对话」只是摆设）
 *
 * ## 为什么同时测两边实现
 *
 * 主进程（`electron/cerebro/project-model.ts`）与渲染层
 * （`src/project-group.ts`）因进程边界各自实现了一份路径判据。
 * 两边漂移的症状极隐蔽：侧栏把项目内会话显示在「最近会话」里，
 * 点进去却落在项目目录 —— 用户会以为分组是随机的。
 * 所以这里必须**交叉核对两边的判定结果一致**。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const fails = [];

async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails.push({ name, msg: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

/** 用 esbuild 把一个 TS 模块打成临时 mjs（项目既有门禁模式）。 */
function bundle(relPath, name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-proj-"));
  const entry = path.join(tmp, "entry.ts");
  const out = path.join(tmp, `${name}.mjs`);
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, relPath))};`, "utf-8");
  execFileSync(
    path.join(ROOT, "node_modules/.bin/esbuild"),
    [entry, "--bundle", "--format=esm", "--platform=node", `--outfile=${out}`, "--log-level=error"],
    { cwd: ROOT },
  );
  return out;
}

const M = await import(bundle("electron/cerebro/project-model.ts", "main"));
const R = await import(bundle("src/project-group.ts", "renderer"));
const W = await import(bundle("electron/cerebro/workspace.ts", "workspace"));

console.log("\n== id 规范化：进磁盘路径的东西必须窄字符集 ==");

await check("非法字符被替换、首尾分隔符被剥掉", () => {
  assert.equal(M.normalizeProjectId("my app!!"), "my-app");
  assert.equal(M.normalizeProjectId("../../etc/passwd"), "etc-passwd");
  assert.equal(M.normalizeProjectId("--x--"), "x");
});

await check("路径穿越字符**不可能**存活", () => {
  const hostile = ["../..", "..", "a/../b", "a\\..\\b", "./."];
  for (const h of hostile) {
    const id = M.normalizeProjectId(h);
    assert.ok(!id.includes(".."), `「${h}」规范化后仍含 ..：${id}`);
    assert.ok(!id.includes("/") && !id.includes("\\"), `「${h}」规范化后仍含分隔符：${id}`);
  }
});

await check("全非法字符 → 空串（调用方必须拒绝，不能自己编兜底）", () => {
  assert.equal(M.normalizeProjectId("///"), "");
  assert.equal(M.normalizeProjectId("   "), "");
});

await check("名称允许中文，但去控制字符并限长", () => {
  assert.equal(M.normalizeProjectName("我的项目", "x"), "我的项目");
  assert.equal(M.normalizeProjectName("a\u0000b\u001fc", "x"), "a b c");
  assert.equal(M.normalizeProjectName("", "fallback"), "fallback");
  assert.ok(M.normalizeProjectName("x".repeat(200), "f").length <= 80);
});

console.log("\n== sanitizeProject：坏条目宁可丢弃也不静默修正 ==");

await check("缺 id / root 为空 → 丢弃", () => {
  assert.equal(M.sanitizeProject({ root: "t/_projects/p1" }), null);
  assert.equal(M.sanitizeProject({ id: "p1" }), null);
  assert.equal(M.sanitizeProject(null), null);
});

await check("root 是绝对路径 → 丢弃（绕开工作卷约束的唯一入口）", () => {
  assert.equal(M.sanitizeProject({ id: "p1", root: "/Users/qz/Desktop/my-app" }), null);
  assert.equal(M.sanitizeProject({ id: "p1", root: "C:\\work\\app" }), null);
});

await check("root 含 .. → 丢弃", () => {
  assert.equal(M.sanitizeProject({ id: "p1", root: "t/../_projects/p1" }), null);
});

await check("合法项目保留，name 缺失回落 id", () => {
  const p = M.sanitizeProject({ id: "p1", root: "t/_projects/p1" });
  assert.ok(p);
  assert.equal(p.name, "p1");
  assert.equal(p.root, "t/_projects/p1");
  assert.deepEqual(p.linkedDirs, []);
});

await check("linkedDirs 只留绝对路径、去重、限 8 条", () => {
  const p = M.sanitizeProject({
    id: "p1", root: "t/_projects/p1",
    linkedDirs: ["/a", "/a", "relative/x", "/b", "/c", "/d", "/e", "/f", "/g", "/h", "/i"],
  });
  assert.ok(p);
  assert.deepEqual(p.linkedDirs, ["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h"]);
});

await check("sanitizeStore 丢弃坏条目、按 id 去重", () => {
  const s = M.sanitizeStore({
    projects: [
      { id: "a", root: "t/_projects/a" },
      { id: "a", root: "t/_projects/a2" },   // 重复 id：保留先出现的
      { id: "b" },                            // 缺 root：丢弃
      { id: "c", root: "t/_projects/c" },
    ],
  });
  assert.deepEqual(s.projects.map((p) => p.id), ["a", "c"]);
  assert.equal(s.projects[0].root, "t/_projects/a");
});

console.log("\n== 路径换算：项目根 / 项目记忆 / 会话归属 ==");

await check("projectRootOf = {tenant}/_projects/{id}", () => {
  assert.equal(M.projectRootOf("t1", "p1"), "t1/_projects/p1");
  /* 空租户 fail-closed，不猜 */
  assert.equal(M.projectRootOf("", "p1"), "");
});

await check("项目记忆路径落在项目根内", () => {
  assert.equal(M.projectMemoryRelPath("t1", "p1"), "t1/_projects/p1/MEMORY.md");
});

await check("★ 同一项目的两个会话工作区互不重叠", () => {
  const root = M.projectRootOf("t1", "p1");
  const a = W.sessionWorkspace({ tenantId: "t1", conversationId: "p1-task-1", projectRoot: root });
  const b = W.sessionWorkspace({ tenantId: "t1", conversationId: "p1-task-2", projectRoot: root });
  const project = path.resolve(W.CEREBRO_WORKSPACE, root);
  assert.notEqual(a, b, "两个会话算出了同一个工作区");
  assert.equal(a, path.join(project, "_conversations", "p1-task-1"));
  assert.equal(b, path.join(project, "_conversations", "p1-task-2"));
  assert.equal(path.dirname(M.projectMemoryRelPath("t1", "p1")), root);
  assert.ok(!a.endsWith(`${path.sep}MEMORY.md`) && !a.includes(`${path.sep}MEMORY.md`));
});

await check("项目会话缺少会话边界时 fail-closed，不退回共享项目根", () => {
  const root = M.projectRootOf("t1", "p1");
  const project = path.resolve(W.CEREBRO_WORKSPACE, root);
  assert.equal(W.sessionWorkspace({ tenantId: "t1", conversationId: "", projectRoot: root }), "");
  assert.equal(W.sessionWorkspace({ tenantId: "t1", conversationId: "../..", projectRoot: root }), "");
  const escaped = W.sessionWorkspace({ tenantId: "t1", conversationId: "../x", projectRoot: root });
  assert.equal(escaped, path.join(project, "_conversations", "x"));
  assert.ok(!escaped.startsWith(path.dirname(project) + path.sep) || escaped.startsWith(project + path.sep));
});

await check("★ 普通会话（租户级）不被误判为项目内", () => {
  assert.equal(M.projectIdOfPath("t1", "/ws/t1/_conversations/c1"), null);
});

await check("★ 项目内会话能反推出项目 id", () => {
  assert.equal(M.projectIdOfPath("t1", "/ws/t1/_projects/p1/_conversations/c1"), "p1");
});

/**
 * 租户名不再参与判据。
 *
 * 2026-10-26 实测：settings.tenantId 是空串（真实租户在主进程 identity），
 * 旧判据要求路径里出现 `/{tenant}/_projects/`，于是项目目录下的 3 个会话
 * 全部被判成未归属 —— 项目展开写"还没有会话"，会话全堆在「最近会话」。
 * 所以空租户也必须能从路径反推出项目 id。
 */
await check("★ 租户 id 为空时仍能从路径反推出项目（否则会话全掉进最近会话）", () => {
  const p = "/ws/tenant-east-gov/_projects/pmvoz7wvp-e3rk/_conversations/pmvoz7wvp-e3rk-task-1";
  assert.equal(M.projectIdOfPath("", p), "pmvoz7wvp-e3rk");
  assert.equal(R.projectIdFromPath("", p), "pmvoz7wvp-e3rk");
});

await check("没有 _projects 段的路径不误判（含名字里带 _projects 的普通目录）", () => {
  assert.equal(M.projectIdOfPath("t1", "/ws/t1/_conversations/c1"), null);
  assert.equal(M.projectIdOfPath("", "/ws/my-_projects-notes/file"), null);
});

await check("Windows 反斜杠路径同样能判", () => {
  assert.equal(M.projectIdOfPath("t1", "C:\\ws\\t1\\_projects\\p1\\_conversations\\c1"), "p1");
  assert.equal(M.projectIdOfPath("t1", "C:\\ws\\t1\\_conversations\\c1"), null);
});

console.log("\n== groupConversationsByProject：顺序与兜底 ==");

await check("按项目分组、未归属进 loose、**顺序保持输入顺序**", () => {
  const convs = [
    { id: "c1", path: "/ws/t/_conversations/c1" },
    { id: "c2", path: "/ws/t/_projects/p/_conversations/c2" },
    { id: "c3", path: "/ws/t/_projects/p/_conversations/c3" },
    { id: "c4", path: "/ws/t/_conversations/c4" },
  ];
  const g = M.groupConversationsByProject("t", convs, (c) => c.path);
  assert.deepEqual(g.loose.map((c) => c.id), ["c1", "c4"]);
  assert.deepEqual(g.byProject.get("p").map((c) => c.id), ["c2", "c3"]);
});

await check("空租户不再把项目内会话丢进 loose（路径自己能说明归属）", () => {
  const g = M.groupConversationsByProject(
    "", [{ id: "c", path: "/ws/t/_projects/p/_conversations/c" }], (c) => c.path,
  );
  assert.equal(g.loose.length, 0);
  assert.deepEqual((g.byProject.get("p") ?? []).map((c) => c.id), ["c"]);
});

console.log("\n== ★ 两边实现必须一致（进程边界导致的两份代码）==");

await check("主进程与渲染层对同一批路径判定完全一致", () => {
  const tenant = "t1";
  const cases = [
    "/ws/t1/_conversations/c1",
    "/ws/t1/_projects/p1/_conversations/c2",
    "/ws/t1/_projects/p1/nested/deep/c3",
    "/ws/t11/_projects/p9/_conversations/c4",
    "/ws/t1/_projects/_conversations/c5",
    "/ws/t1/_projects/p-1_x/_conversations/c6",
    "C:\\ws\\t1\\_projects\\p2\\_conversations\\c7",
    "/elsewhere/t1/_projects/p3/_conversations/c8",
  ];
  for (const c of cases) {
    assert.equal(
      M.projectIdOfPath(tenant, c),
      R.projectIdFromPath(tenant, c),
      `两边判定不一致：${c}`,
    );
  }
});

await check("两边的目录名常量一致", () => {
  assert.equal(M.PROJECTS_DIRNAME, R.PROJECTS_DIRNAME);
});

console.log("\n== 排序与 id 生成 ==");

await check("项目按最近活动倒序（不是创建时间）", () => {
  const a = { id: "a", name: "A", root: "r/a", linkedDirs: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const b = { id: "b", name: "B", root: "r/b", linkedDirs: [], createdAt: "2026-03-01", updatedAt: "2026-10-01" };
  const c = { id: "c", name: "C", root: "r/c", linkedDirs: [], createdAt: "2026-05-01", updatedAt: "2026-06-01" };
  assert.deepEqual(M.orderProjects([a, b, c]).map((p) => p.id), ["b", "c", "a"]);
});

await check("新项目 id 唯一（带随机后缀，避免并发撞车）", () => {
  const ids = new Set();
  for (let i = 0; i < 50; i++) ids.add(M.newProjectId(Date.now(), () => i / 50));
  assert.ok(ids.size > 40, `id 重复过多：${ids.size}/50`);
  assert.ok(/^p[a-z0-9]+-[a-z0-9]{4}$/.test([...ids][0]), `格式异常：${[...ids][0]}`);
});

await check("项目内会话 id 带项目前缀（trace 里能看出归属）", () => {
  assert.equal(M.newConversationIdInProject("p1", 1700000000000), "p1-task-1700000000000");
});

const L = await import(bundle("src/conversation-label.ts", "label"));

await check("★ 会话标题优先用首句，时间单独显示且不占标题", () => {
  const now = Date.parse("2026-10-29T15:41:00+08:00");
  const ts = now - 2 * 60 * 1000;
  assert.equal(L.conversationListLabel(`task-${ts}`, "Cortex多智能体架构可行性评估", now), "Cortex多智能体架构可行性评估");
  assert.equal(L.conversationDateLabel(`task-${ts}`, now), "今天");
  const yesterday = now - 26 * 60 * 60 * 1000;
  assert.equal(L.conversationDateLabel(`task-${yesterday}`, now), "昨天");
  assert.equal(L.conversationListLabel(`task-${ts}`, "", now), "新建对话 · 今天");
  assert.equal(L.conversationListLabel("manual-name", "", now), "manual-name");
});

console.log("\n== 源码接线：项目真的接进了会话列表 / 记忆注入 / UI ==");

const strip = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/^\s*\/\/.*$/gm, " ");

const runtime = strip(fs.readFileSync(path.join(ROOT, "electron/pi-runtime.ts"), "utf-8"));
const main = strip(fs.readFileSync(path.join(ROOT, "electron/main.ts"), "utf-8"));
const app = strip(fs.readFileSync(path.join(ROOT, "src/App.tsx"), "utf-8"));
const hook = strip(fs.readFileSync(path.join(ROOT, "src/usePiRuntime.ts"), "utf-8"));

await check("★ listConversations 同时扫租户级与项目级两个层级", () => {
  const i = runtime.indexOf("listConversations(): ConversationSnapshot[]");
  assert.ok(i > 0, "找不到 listConversations");
  const seg = runtime.slice(i, i + 2600);
  assert.ok(/_conversations/.test(seg), "未扫租户级 _conversations");
  assert.ok(/proj\.root|_projects/.test(seg), "未扫项目级 _projects/*/_conversations");
});

await check("★ 项目根从清单推导，不直接信任 IPC 传来的路径", () => {
  assert.ok(/private resolveProjectRoot\(\)/.test(runtime), "缺少 resolveProjectRoot");
  const i = runtime.indexOf("private get wctx()");
  const seg = runtime.slice(i, i + 400);
  assert.ok(/resolveProjectRoot\(\)/.test(seg), "wctx 没用项目解析结果");
  assert.ok(!/projectRoot:\s*this\.opts\.projectRoot/.test(seg), "wctx 仍在直接用 opts.projectRoot");
});

await check("★ 项目记忆接进 collectMemoryFacts（否则「持续对话」是摆设）", () => {
  const i = runtime.indexOf("private collectMemoryFacts()");
  assert.ok(i > 0, "找不到 collectMemoryFacts");
  const end = runtime.indexOf("readMemory(", i);
  const seg = runtime.slice(i, end > i ? end : i + 9000);
  assert.ok(/projectMemoryPath\(/.test(seg), "注入链未读项目记忆");
  assert.ok(/domain: "project"/.test(seg), "项目事实未打 project 标签（分不清来源）");

  /**
   * ⚠️ 只断言"段内有 projectMemoryPath 字样"会被**死代码**骗过：
   * `const projId = undefined as string | undefined; if (projId) {...}`
   * 这种变异仍然全绿（实测捕获不到）。
   *
   * 所以断言**取值来源**：projId 必须来自 currentProjectId，
   * 而不是被置空/写死。项目 id 拿不到时项目记忆整段就不会执行，
   * 而"持续对话"正是靠这一段。
   */
  assert.ok(
    /const projId = this\.currentProjectId;/.test(seg),
    "projId 必须取自 this.currentProjectId（置空/写死会让项目记忆永不注入）",
  );
});

await check("项目记忆注入位置在域层之后、通用层之前", () => {
  const iFacts = runtime.indexOf("private collectMemoryFacts()");
  const seg = runtime.slice(iFacts, iFacts + 9000);
  const iDomain = seg.indexOf("for (const d of this.memoryDomains)");
  const iProject = seg.indexOf('domain: "project"');
  const iGeneral = seg.indexOf("const generalRaw");
  assert.ok(iDomain > 0 && iProject > 0 && iGeneral > 0, "缺某一层");
  assert.ok(iDomain < iProject, "项目层必须在域层之后（模型对靠前内容权重更高，具体优先）");
  assert.ok(iProject < iGeneral, "项目层必须在通用层之前");
});

await check("★ 项目层**必须单独渲染**（否则收集到了也进不了注入）", () => {
  /**
   * ## 这是一条真实缺陷的回归守卫（2026-10-26 实测踩到）
   *
   * `readMemory()` 的渲染循环只遍历 `memoryDomains`，而项目层用的是
   * `domain: "project"` —— 它不在 memoryDomains 里（后者是智能体的
   * 能力域 coding/office，与项目是两个维度）。所以如果不在渲染阶段
   * 单独取一次 `byDomain.get("project")`，项目事实会躺在 byDomain 里
   * 没人读。
   *
   * 末尾虽有个"兜底"分支，但它只在 `sections.length === 0` 时才跑，
   * 有任何域事实时永远不执行 —— 于是失败是**完全静默的**：
   * 文件写成功、界面显示有内容，模型却看不到，用户只会觉得"没记住"。
   *
   * 断言落在 readMemory 方法体内，且必须出现独立的 project 段渲染。
   */
  const iRead = runtime.indexOf("private readMemory()");
  assert.ok(iRead > 0, "找不到 readMemory");
  const end = runtime.indexOf("memoryInjectionProbe", iRead);
  const seg = runtime.slice(iRead, end > iRead ? end : iRead + 3000);
  assert.ok(
    /byDomain\.get\("project"\)/.test(seg),
    "readMemory 未单独取 project 段 —— 项目记忆会被静默丢弃",
  );
  assert.ok(/【本项目】/.test(seg), "readMemory 未渲染「本项目」分段标题");
});

await check("注入探针存在且走 readMemory（可观测性）", () => {
  assert.ok(/memoryInjectionProbe\(\)/.test(runtime), "缺少注入探针");
  const i = runtime.indexOf("memoryInjectionProbe()");
  const seg = runtime.slice(i, i + 400);
  assert.ok(/this\.readMemory\(\)/.test(seg), "探针必须复用 readMemory，否则测的不是真实注入");
  assert.ok(main.includes('"cerebro:memory:injection"'), "探针未暴露 IPC");
});

await check("★ 建项目真的建目录（只写记录会让文件工具报错在很靠后）", () => {
  const i = runtime.indexOf("createProject(input:");
  assert.ok(i > 0, "缺少 createProject");
  const seg = runtime.slice(i, i + 2600);
  assert.ok(/mkdirSync\(/.test(seg), "createProject 未建目录");
  assert.ok(/_conversations/.test(seg), "未建会话子目录");
});

await check("★ 删项目只删记录，不删目录（产物不可逆）", () => {
  const i = runtime.indexOf("deleteProject(id: string)");
  assert.ok(i > 0, "缺少 deleteProject");
  const seg = runtime.slice(i, i + 1600);
  assert.ok(!/rmSync\(/.test(seg), "deleteProject 竟然删了磁盘目录 —— 用户产物不可逆");
  assert.ok(/filter\(/.test(seg), "未从清单移除记录");
});

await check("IPC 通道齐全（清单/建/改/删/新会话/记忆读写）", () => {
  for (const ch of [
    "cerebro:projects",
    "cerebro:projects:create",
    "cerebro:projects:update",
    "cerebro:projects:delete",
    "cerebro:projects:new-conversation",
    "cerebro:projects:memory",
    "cerebro:projects:memory:save",
  ]) {
    assert.ok(main.includes(`"${ch}"`), `缺 IPC 通道 ${ch}`);
  }
});

await check("pi:start 传递 projectId（只传 id，不传路径）", () => {
  /**
   * 不能再用 `main.indexOf('"pi:start"')` 往后切 2200 字：那是内联 handler
   * 时代的定位法。现在注册写成 `ipcMain.handle("pi:start", handlePiStart)`，
   * 处理函数体在注册点**之前**，往后只会切到 pi:prompt 等无关通道 ——
   * 接线明明还在却恒报「未传 projectId」（2026-11-07 假红）。
   * 改成：先锁住注册确实绑到 handlePiStart，再只在该函数体内找接线。
   */
  assert.ok(
    /ipcMain\.handle\(\s*"pi:start"\s*,\s*handlePiStart\s*\)/.test(main),
    "pi:start 的处理器不再是 handlePiStart，本门禁需要重新定位",
  );
  const start = main.indexOf("const handlePiStart = async");
  assert.ok(start > 0, "找不到 handlePiStart 定义");
  const reg = main.indexOf('ipcMain.handle("pi:start"', start);
  assert.ok(reg > start, "handlePiStart 定义与注册顺序异常");
  const seg = main.slice(start, reg);
  assert.ok(/projectId:\s*opts\.projectId/.test(seg), "pi:start 未传 projectId");
  // 只传 id：项目根必须由主进程按清单推导，渲染层给路径等于绕开工作卷约束
  assert.ok(
    !/\b(?:projectRoot|projectPath|projectDir)\s*:\s*opts\./.test(seg),
    "pi:start 把渲染层传来的项目路径塞进了构造参数",
  );
});

await check("★ 渲染层切换会话带 projectId（否则切到租户级同名目录）", () => {
  const i = hook.indexOf("const switchConversation = useCallback");
  assert.ok(i > 0, "找不到 switchConversation");
  const seg = hook.slice(i, i + 900);
  assert.ok(/projectId/.test(seg), "switchConversation 未接受 projectId");
  assert.ok(/start\(\{\s*conversationId,\s*projectId\s*\}\)/.test(seg), "未把 projectId 传给 start");
});

await check("侧栏有项目区块，且「最近会话」只列未归属会话", () => {
  assert.ok(/section-label[^]{0,40}项目/s.test(app), "侧栏缺项目区块");
  assert.ok(/grouped\.loose/.test(app), "「最近会话」仍用全量列表（会与项目内会话重复）");
  assert.ok(/lanes\.recent/.test(app), "最近会话没有改用未归属桶");
  assert.ok(/openProjectConversation/.test(app), "缺项目内会话的打开入口");
});

await check("项目 UI 不出现重复的会话条目（同一会话只能在预算里出现一次）", () => {
  /**
   * 关键不变式：项目区块用 `grouped.byProject`，最近会话用 `grouped.loose`。
   * 两者若都用全集，会话会出现两次 —— 删一个另一个还在。
   */
  const iProj = app.indexOf("grouped.byProject");
  const iLoose = app.indexOf("grouped.loose");
  assert.ok(iProj > 0 && iLoose > 0, "两处分组数据源缺一");
  assert.ok(!/orderConversations\(\s*rt\.conversations/.test(app),
    "最近会话仍在用 rt.conversations 全集（会重复显示项目内会话）");
  assert.ok(/bucketSidebar\(/.test(app), "置顶没有从项目/最近里拆出去");
});

await check("★ 项目不占主导航（对齐 WorkBuddy：入口在首页工作空间弹层）", () => {
  const dataTs = fs.readFileSync(path.join(ROOT, "src/data.ts"), "utf-8");
  assert.ok(!/export type Page = [^\n]*"项目"/.test(dataTs),
    "Page 类型仍含「项目」——主导航会渲染出项目项");
  assert.ok(!/\{ id: "projects"/.test(app), "NAV 里仍有 projects 项（用户明确要求撤掉）");
  assert.ok(!/import ProjectsPage/.test(app), "App 仍引用 ProjectsPage（已改为工作区页内嵌面板）");
  assert.ok(!/page === "项目"/.test(app), "仍有「项目」页路由");
});

await check("★ 首页有工作空间选择器，且只在首页渲染", () => {
  const picker = fs.readFileSync(path.join(ROOT, "src/WorkspacePicker.tsx"), "utf-8");
  assert.ok(/选择工作空间/.test(picker), "选择器缺「选择工作空间」文案");
  assert.ok(/新建工作空间/.test(picker), "弹层缺「新建工作空间」入口");
  assert.ok(/打开本地文件夹/.test(picker), "弹层缺「打开本地文件夹」入口");
  assert.ok(/openPath\(/.test(picker), "打开本地文件夹没有真实落到 openPath");
  /* 当前归属必须由会话路径反推（_projects/{id}/...），不能查表 */
  assert.ok(/projectIdFromPath\(/.test(picker), "当前工作空间不是从会话路径反推的");
  /* 选择器必须贴在输入卡片正下方：children 渲染在 composer-wrap **内部**，
     且由 `isHome ?` 守卫。放在 composer-wrap 外面会被它的下边距隔出一条缝，
     变回悬浮按钮 —— 那正是用户指出的错误样式。 */
  const chat = fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8");
  const iWrap = chat.indexOf("composer-wrap");
  const iGuard = chat.indexOf("{isHome ? children : null}");
  assert.ok(iWrap > 0 && iGuard > iWrap, "选择器没有贴在 composer-wrap 内部（会脱离输入卡片）");
  /* 首页分支不得再渲染一次（否则出现两条工作空间条） */
  const iHome = chat.indexOf("if (isHome) {");
  assert.ok(iHome > 0 && chat.indexOf("{children}", iHome) < 0,
    "children 在首页分支又被渲染了一次（会出现两条工作空间条）");
});

await check("项目记忆从对话页抽屉打开，数据来源都是真实 IPC", () => {
  const panel = fs.readFileSync(path.join(ROOT, "src/ProjectPanel.tsx"), "utf-8");
  assert.ok(/rt\.projects\(\)/.test(panel), "项目面板未从 IPC 取项目清单");
  assert.ok(/rt\.projectMemory\(/.test(panel), "项目面板未读项目记忆");
  assert.ok(/rt\.saveProjectMemory\(/.test(panel), "项目面板不能保存项目记忆");
  assert.ok(/rt\.newProjectConversation\(/.test(panel), "项目面板不能新建会话");
  /* 面板仍嵌在工作区视图里，工作区视图再挂进对话页抽屉。
     2026-10-27：工作区不再占主导航，但管理入口不能悬空。 */
  const ws = fs.readFileSync(path.join(ROOT, "src/pages/WorkspacePage.tsx"), "utf-8");
  assert.ok(/\{children\}/.test(ws), "工作区页没有渲染 children（项目面板挂空）");
  const chat = fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8");
  assert.ok(/ProjectPanel/.test(chat), "对话页没有把 ProjectPanel 挂进工作区抽屉");
  assert.ok(/data-drawer/.test(chat), "对话页没有抽屉锚点（项目记忆入口悬空）");
  assert.ok(!/data-nav="workspace"/.test(app), "工作区又回到了主导航");
  /* 旧页面文件必须删除：留着就是死代码 + 第二份实现 */
  assert.ok(!fs.existsSync(path.join(ROOT, "src/pages/ProjectsPage.tsx")),
    "src/pages/ProjectsPage.tsx 还在（死代码）");
});

fs.rmSync(path.join(os.tmpdir(), "cerebro-proj-"), { recursive: true, force: true });

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ""}`);
if (fails.length) {
  for (const f of fails) console.log(`FAIL ${f.name}: ${f.msg}`);
  process.exit(1);
}
