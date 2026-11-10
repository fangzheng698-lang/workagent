/**
 * 项目功能的**端到端**门禁：真跑 Electron、真建目录、真读写项目记忆。
 *
 * ## 为什么静态门禁不够（verify-project.mjs 已做的那部分）
 *
 * 那边测的是纯逻辑（路径判据、id 清洗、分组）与源码接线。但有三件事
 * 只有真跑才知道：
 *
 *   1. IPC 通道真的通（通道名拼错、preload 没暴露 → 请求直接失败）；
 *   2. 项目目录真的建出来了（`mkdirSync` 那行有没有被执行到）；
 *   3. **项目记忆真的落在它该在的地方**，且换一个会话仍能读到。
 *      第 3 条是"持续对话"的核心承诺 —— 若写到了别的路径，
 *      下一个会话读不到，用户只会觉得"模型没记住"而查不出原因。
 *
 * ## 隔离
 *
 * 用临时 `CEREBRO_WORKSPACE_HOST` + `CEREBRO_USER_DATA`，不碰真实工作区。
 * 跑完删掉自己的临时目录，不动别人的。
 */
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `proj-${Date.now()}`;
const WS = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const UD = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const TENANT = "proj-tenant";

const cleanEnv = { ...process.env };
/* ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node，窗口不创建 */
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: TENANT,
    CEREBRO_CONVERSATION_ID: `${RUN_ID}-init`,
    /* 无人值守自动建账户（ADR-0016）：本门禁不走登录 UI，否则停在登录门 */
    CEREBRO_AUTO_ACCOUNT: "1",
    /* 无人值守自动建账户（ADR-0016）：本门禁不走登录 UI，否则停在登录门 */
    CEREBRO_AUTO_ACCOUNT: "1",
    CEREBRO_USER_DATA: UD,
    CEREBRO_WORKSPACE_HOST: WS,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  /* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  /* 等运行时起来（要建会话目录、读设置） */
  await page.waitForTimeout(7000);

  const bridgeOk = await page.evaluate(() => Boolean(window.cerebro?.projects));
  check("preload 暴露了项目接口", bridgeOk);

  /* ── ① 建项目：既要有记录，也要有目录 ── */
  const created = await page.evaluate(() =>
    window.cerebro.createProject({ name: "门禁项目", linkedDirs: ["/tmp"] }),
  );
  check("createProject 成功", created.ok === true, created.ok ? "" : created.error);
  const pid = created.ok ? created.project.id : "";
  check("项目 id 合法", /^[A-Za-z0-9_-]+$/.test(pid), pid);

  const projRoot = path.join(WS, TENANT, "_projects", pid);
  check("项目目录真的建出来了", fs.existsSync(projRoot), projRoot);
  check("项目内会话目录已建", fs.existsSync(path.join(projRoot, "_conversations")));
  check("项目清单落盘", fs.existsSync(path.join(WS, TENANT, "_projects.json")));

  /* ── ② 清单可读回 ── */
  const list = await page.evaluate(() => window.cerebro.projects());
  const mine = list.find((p) => p.id === pid);
  check("清单里能查到刚建的项目", Boolean(mine));
  check("清单带 conversationCount 字段", mine && typeof mine.conversationCount === "number",
    mine ? `count=${mine.conversationCount}` : "");

  /* ── ③ 项目内建会话：目录必须在项目下 ── */
  const conv = await page.evaluate((id) => window.cerebro.newProjectConversation(id), pid);
  check("newProjectConversation 成功", conv.ok === true, conv.ok ? "" : conv.error);
  if (conv.ok) {
    check("会话落在项目内（不是租户级）", conv.path.includes(`/_projects/${pid}/_conversations/`), conv.path);
    check("会话目录存在", fs.existsSync(conv.path));
  }

  /* ── ④ 「项目里的持续对话」的真正验证：记忆写到项目内且能读回 ── */
  const MEM = "- 这个项目用 pnpm\n- 测试：pnpm vitest run\n";
  const saved = await page.evaluate(
    ([id, text]) => window.cerebro.saveProjectMemory(id, text),
    [pid, MEM],
  );
  check("saveProjectMemory 成功", saved.ok === true, saved.ok ? "" : saved.error);

  const memFile = path.join(projRoot, "MEMORY.md");
  check("项目记忆落在项目根内", fs.existsSync(memFile), memFile);
  check("磁盘内容与写入一致", fs.existsSync(memFile) && fs.readFileSync(memFile, "utf-8") === MEM);

  const readBack = await page.evaluate((id) => window.cerebro.projectMemory(id), pid);
  check("读回内容一致", readBack.ok === true && readBack.text === MEM);
  check("读回的路径指向项目根内", readBack.ok === true && readBack.path === memFile, readBack.path ?? "");

  /**
   * ★★ 最关键的一条：项目记忆必须**真的进入注入内容**。
   *
   * 只验证"文件写成功"是不够的 —— 2026-10-26 实测发现：项目事实被
   * 收集进了 facts，但 `readMemory()` 的渲染只遍历 memoryDomains，
   * 项目层（domain: "project"）永远进不了 sections。磁盘文件在、
   * 界面也显示有内容，唯独模型看不到，且没有任何报错。
   *
   * ⚠️ 前提：必须**切进项目内的那个会话**。当前 runtime 还在启动时的
   * 租户级会话，那里 `currentProjectId` 是空的，项目层根本不会参与收集。
   * 直接在旧会话上断言会得到"注入里没有项目记忆"，而那是正确行为 ——
   * 断言必须建立在"确实在项目里"这个前提上。
   */
  if (conv.ok) {
    await page.evaluate(
      ([convId, projectId]) => window.cerebro.start({ conversationId: convId, projectId }),
      [conv.conversationId, pid],
    );
    await page.waitForTimeout(3000);
  }

  const injection = await page.evaluate(() => window.cerebro.memoryInjection());
  check("★ 项目记忆进入注入内容（pnpm 那条）", injection.includes("这个项目用 pnpm"), injection.slice(0, 160));
  check("★ 注入内容带「本项目」分段", injection.includes("【本项目】"));
  /* 顺序：项目段在通用段之前（越具体越靠前） */
  const iP = injection.indexOf("【本项目】");
  const iG = injection.indexOf("【通用】");
  check("项目段排在通用段之前", iP >= 0 && (iG < 0 || iP < iG), `proj=${iP} general=${iG}`);

  /* ── ⑤ 会话列表同时包含租户级与项目级 ── */
  const convs = await page.evaluate(() => window.cerebro.conversations());
  const inProject = convs.filter((c) => c.path.includes(`/_projects/${pid}/`));
  check("会话列表里能看到项目内的会话", inProject.length > 0, `项目内 ${inProject.length} 条`);

  /* ── ⑥ 删项目：记录消失，目录保留（用户产物不可逆） ── */
  const removed = await page.evaluate((id) => window.cerebro.deleteProject(id), pid);
  check("deleteProject 成功", removed.ok === true, removed.ok ? "" : removed.error);
  const after = await page.evaluate(() => window.cerebro.projects());
  check("清单里已不含该项目", !after.some((p) => p.id === pid));
  check("★ 目录与产物仍然保留", fs.existsSync(projRoot) && fs.existsSync(memFile), projRoot);

  /* ── ⑦ 侧栏与首页选择器真的渲染出项目入口 ──
   *
   * 2026-10-26 起项目不再占主导航（对齐 WorkBuddy）：入口改成
   * 首页输入框下方的「选择工作空间」弹层 + 侧栏分组 + 工作区页面板。
   * 这里断言的是新结构：
   *   · 首页有「选择工作空间」触发按钮；
   *   · 点开弹层能看到「新建工作空间」（真实数据源渲染出的界面）；
   *   · 导航里**没有** projects 项（防回归：主导航悄悄长回来）。
   */
  const sidebarHasProjects = await page.evaluate(() => {
    const t = document.body.innerText || "";
    return t.includes("项目") && t.includes("最近会话");
  });
  check("侧栏同时有「项目」与「最近会话」区块", sidebarHasProjects);

  check("★ 主导航没有「项目」项（不占主功能栏）",
    await page.evaluate(() => !document.querySelector('[data-nav="projects"]')));

  const homeHasPicker = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="ws-trigger"]');
    return Boolean(el) && (document.body.innerText || "").includes("选择工作空间");
  });
  check("★ 首页有「选择工作空间」触发按钮", homeHasPicker);

  /* 点开弹层：应看到新建入口与（若还有项目）工作空间列表 */
  await page.evaluate(() => {
    const b = document.querySelector('[data-testid="ws-trigger"]');
    if (b) b.click();
  });
  await page.waitForTimeout(400);
  const popText = await page.evaluate(() => document.body.innerText || "");
  check("弹层有「新建工作空间」入口", popText.includes("新建工作空间"));
  check("弹层有「打开本地文件夹」入口", popText.includes("打开本地文件夹"));

  /* 项目记忆不再占主导航（2026-10-27）。
     入口改到对话页右上角「工作区」抽屉 —— 那是有当前对话时才出现的。
     这里不发 prompt（会真跑模型），只锁死「主导航里没有它」。
     抽屉本身由 verify-project.mjs 的源码断言守住。 */
  check("主导航没有「工作区」项",
    await page.evaluate(() => !document.querySelector('[data-nav="workspace"]')));
} finally {
  await app.close().catch(() => {});
  cleanupOwnedDirs({
    userData: UD,
    workspace: WS,
    passed: fails === 0,
    runId: RUN_ID,
  });
}

console.log(fails === 0 ? "\n项目端到端门禁通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
