/**
 * 项目规约（AGENTS.md）—— 真实链路验证。
 *
 * ## 这份门禁要证明什么
 *
 * 纯逻辑单测只能证明"解析函数对"，证明不了"规约真的进了发给模型的请求"。
 * 注入链路上任何一处断（读取用了错的路径、块被 filter 掉、拼装时漏拼），
 * 单测都不会红，而用户看到的是"我写了 AGENTS.md 但它不听"。
 *
 * 所以这里走真实 Electron + 真实请求抓包，断言四件事：
 *
 *   1. 项目根 AGENTS.md 的内容**逐字**出现在 system 里（证明链路通）。
 *   2. 工作区根与项目根**同时**注入，且项目根在后（证明两级都生效）。
 *   3. 删掉文件后下一轮不再注入（证明每轮重读、不是缓存）。
 *   4. 超限文件整份拒绝且 journal 有记账（证明超限不静默）。
 *
 * ## 为什么自建临时工作区
 *
 * 直接往用户真实工作区写 AGENTS.md 会污染用户项目 —— 跑一次门禁就
 * 在别人仓库里留下一个文件。这里用 CEREBRO_WORKSPACE 指向临时目录，
 * 会话与规约全落在 /tmp 下，结束后整目录删除。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const DUMP = "/tmp/cerebro-provider-request.json";
const TENANT = "tenant-east-gov";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── 临时工作区：两级 AGENTS.md 都由本门禁生成 ── */
const TMP_WS = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-instr-"));
const WORKSPACE_INSTR = "工作区级规则：提交只 git add 自己的文件，绝不 git add -A。";
const PROJECT_INSTR = "项目级规则：本仓库前端产物在 dist2，禁用 vite 默认 dist。";
fs.writeFileSync(path.join(TMP_WS, "AGENTS.md"), WORKSPACE_INSTR, "utf-8");

/**
 * 项目级规约必须落在**项目清单里的 root**。
 *
 * 为什么不能用 this.workspace（会话目录）：那是每次对话一个新目录，
 * 在那里读 AGENTS.md 永远是空。运行时的项目锚点只有 `_projects.json`
 * 的 `root`，所以门禁必须建一个真实项目条目，而不是传个 cwd 糊过去 ——
 * 传 cwd 的写法会让门禁"通过"却掩盖了产品真实行为。
 */
const PROJECT_ID = "instr-gate-project";
const PROJECT_ROOT_REL = `${TENANT}/_projects/${PROJECT_ID}`;
const PROJECT_DIR = path.join(TMP_WS, PROJECT_ROOT_REL);
fs.mkdirSync(PROJECT_DIR, { recursive: true });
fs.writeFileSync(path.join(PROJECT_DIR, "AGENTS.md"), PROJECT_INSTR, "utf-8");
fs.mkdirSync(path.join(TMP_WS, TENANT), { recursive: true });
fs.writeFileSync(
  path.join(TMP_WS, TENANT, "_projects.json"),
  JSON.stringify(
    {
      version: 1,
      projects: [
        {
          id: PROJECT_ID,
          name: "instr-gate",
          root: PROJECT_ROOT_REL,
          linkedDirs: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    },
    null,
    2,
  ),
  "utf-8",
);

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";
env.CEREBRO_WORKSPACE = TMP_WS;
env.CEREBRO_WORKSPACE_HOST = TMP_WS;

/** 抓一轮请求，取出规约块原文。null = 请求没落盘。 */
let started = false;
async function grabInstructionsBlock(win, convId, prompt) {
  if (!started) {
    await win.evaluate(
      (args) => window.cerebro.start({
        tenantId: args.tenantId,
        conversationId: args.convId,
        trust: "partial",
        projectId: args.projectId,
      }),
      { tenantId: TENANT, convId, projectId: PROJECT_ID },
    );
    await win.waitForTimeout(1500);
    started = true;
  }
  fs.rmSync(DUMP, { force: true });
  await win.evaluate((p) => window.cerebro.prompt(p), prompt);
  for (let i = 0; i < 40; i++) {
    await win.waitForTimeout(500);
    if (fs.existsSync(DUMP)) break;
  }
  if (!fs.existsSync(DUMP)) return null;
  const body = JSON.parse(fs.readFileSync(DUMP, "utf-8"));
  const sys = (body.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
  const m = /<cerebro-project-instructions>\n([\s\S]*?)\n<\/cerebro-project-instructions>/.exec(sys);
  return m ? m[1] : "";
}

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve(".")],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });

try {
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1500);

  /* ── 1. 两级都注入，逐字对上 ── */
  const block = await grabInstructionsBlock(win, "instr-gate-a", "只回两个字：收到");
  check("抓到规约块（注入链路通）", block !== null && block.length > 0,
    block === null ? "请求未落盘" : `块 ${block.length} 字符`);
  check("项目根 AGENTS.md 内容逐字出现在 system 里",
    (block || "").includes(PROJECT_INSTR), `实际：${(block || "").slice(0, 120)}`);
  check("工作区根 AGENTS.md 同时注入",
    (block || "").includes(WORKSPACE_INSTR), "两级应并存而非覆盖");

  const iW = (block || "").indexOf(WORKSPACE_INSTR);
  const iP = (block || "").indexOf(PROJECT_INSTR);
  check("项目规约排在工作区规约之后（就近优先）", iW >= 0 && iP > iW,
    `workspace@${iW} project@${iP}`);
  check("带来源路径注释，可审计", /<!-- 项目规约: /.test(block || ""));

  /* ── 2. 删掉项目规约，下一轮不再注入（证明每轮重读） ── */
  fs.rmSync(path.join(PROJECT_DIR, "AGENTS.md"), { force: true });
  const after = await grabInstructionsBlock(win, "instr-gate-b", "再回两个字：好的");
  check("删除后项目规约不再注入（每轮重读，不是缓存）",
    after !== null && !after.includes(PROJECT_INSTR), "缓存了就仍会出现");
  check("工作区规约仍在（消失的是项目级，不是整块）",
    (after || "").includes(WORKSPACE_INSTR));

  /* ── 3. 超限整份拒绝，且不静默 ── */
  const huge = "x".repeat(25 * 1024);
  fs.writeFileSync(path.join(PROJECT_DIR, "AGENTS.md"), huge, "utf-8");
  const hugeBlock = await grabInstructionsBlock(win, "instr-gate-c", "第三个问题");
  check("超限文件不得部分注入", !(hugeBlock || "").includes("xxxxxxxxxx"),
    "出现 x 串说明被截断注入了");
  check("超限后工作区规约仍正常注入", (hugeBlock || "").includes(WORKSPACE_INSTR));

  /**
   * 关键断言：超限必须留下**可查的痕迹**。
   * 用户看到"规约没生效"能查到的唯一入口就是会话的 trace/journal，
   * 都没有就等于静默丢弃。
   *
   * 会话目录在项目根下（`{projectRoot}/_conversations/{conv}`），不是租户根 ——
   * 这是 sessionWorkspace 的显式项目根分支决定的。
   */
  const convDir = path.join(PROJECT_DIR, "_conversations", "instr-gate-c");
  let journalHit = false;
  let journalSearched = [];
  try {
    /* journal 落点由 runtime 的 workspace 决定，不靠猜：整棵树里找 */
    const walk = (dir, depth = 0) => {
      if (depth > 6) return;
      let ents = [];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.name === "journal.jsonl") journalSearched.push(full);
      }
    };
    walk(TMP_WS);
    for (const jp of journalSearched) {
      const rows = fs.readFileSync(jp, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      if (rows.some((r) => (r.blocks ?? []).some((b) => b.name === "project-instructions"))) {
        journalHit = true;
      }
    }
  } catch {
    /* 读不到下面会报 */
  }
  check("journal 记下了 project-instructions 块（可审计）", journalHit,
    `找到 ${journalSearched.length} 份 journal: ${journalSearched.join(", ") || "无"}`);
} finally {
  await app.close().catch(() => {});
  try {
    fs.rmSync(TMP_WS, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响结论 */
  }
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
