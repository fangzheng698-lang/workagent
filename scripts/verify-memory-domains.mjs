/**
 * 记忆分域 —— 真实链路门禁。
 *
 * ## 判据为什么必须落在"请求里真实注入了什么"
 *
 * 记忆是拼进 system prompt 的字符串（`<cerebro-long-term-memory>`）。
 * 改路径、改合并逻辑都可能在状态层看着对，而请求里还是旧内容 ——
 * 上一轮技能域过滤就栽在这一点上（filterInfo 显示 16 条、抓包仍是 79 条）。
 * 所以这里一律抓包比对 system 里真实出现的事实。
 *
 * ## 四组断言
 *
 *  1. **域隔离**：coding 智能体看不到渗透域的事实
 *  2. **通用层可见**：MEMORY.md（通用）对所有域都注入
 *  3. **USER.md 全局**：换域后用户偏好仍在（这是最容易被做错的一条）
 *  4. **迁移安全**：dryRun 不改磁盘；真迁移只复制、不覆盖、不删原文件
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const DUMP = "/tmp/cerebro-provider-request.json";

/**
 * 记忆目录 —— 必须与运行时**算出同一个字符串**，不能手写租户名。
 *
 * ## 为什么原来那句是错的（2026-11-12 修正）
 *
 * 原写法是 `~/CerebroWorkspace/tenant-east-gov/memory`，配合下面 `start()`
 * 里显式传 `tenantId: "tenant-east-gov"`。但账户体系（ADR-0016）上线后，
 * `main.ts` 的 `applyAccountToIdentity` 会用**账户的 workspaceKey** 覆盖
 * 传入的 tenantId —— 本机账户 `qq` 的 workspaceKey 是 `local`。于是：
 *
 *   · 脚本把事实写进 `tenant-east-gov/memory/domains/coding.md`
 *   · 运行时却从 `local/memory/domains/coding.md` 读并注入
 *   · 断言"coding 域事实被注入"必然为假 —— **不是功能坏了，是门禁走错了目录**
 *
 * 这种"门禁自己在测一个没人用的路径"最危险：它会把真实功能报成红，
 * 久而久之所有人都学会忽略这条门禁。
 *
 * ## 解析顺序与 `electron/core/workspace.ts` + `main.ts` 同源
 *
 *   1. `CEREBRO_WORKSPACE_HOST`（显式指定，e2e 常用）
 *   2. `~/CortexWorkspace`（新根，存在优先）
 *   3. `~/CerebroWorkspace`（旧根，兼容）
 *   4. 用户目录：读 `users.json` 里 activeUser 的 workspaceKey，
 *      读不到回落 `local`（PERSONAL_TENANT）
 *
 * 任何一段漂移，门禁就又开始测假路径 —— 所以这里刻意复刻而不是 import
 * （脚本跑在 Node 里，import electron 侧的 TS 会拉进整条依赖链）。
 */
function resolveMemoryDir() {
  const home = os.homedir();
  const envRoot = process.env.CEREBRO_WORKSPACE_HOST;
  const next = path.join(home, "CortexWorkspace");
  const legacy = path.join(home, "CerebroWorkspace");
  const root = envRoot || (fs.existsSync(next) ? next : fs.existsSync(legacy) ? legacy : next);

  /** 账户的 workspaceKey —— 与 main.ts applyAccountToIdentity 同一个权威源。 */
  const userKey = (() => {
    try {
      const file = path.join(home, "Library", "Application Support", "cortex", "users.json");
      const users = JSON.parse(fs.readFileSync(file, "utf-8"));
      const active = (users.users ?? []).find((u) => u.id === users.activeUserId);
      return String(active?.workspaceKey ?? "").trim() || "local";
    } catch {
      return "local";
    }
  })();

  return { root, userKey, dir: path.join(root, userKey, "memory") };
}

const RESOLVED = resolveMemoryDir();
const MEMORY_DIR = RESOLVED.dir;
/** start() 传的 tenantId 必须与 MEMORY_DIR 的 userKey 一致，否则两边再次分叉。 */
const TENANT = RESOLVED.userKey;
/* 打印出来 —— 门禁走错目录时，第一行就能看见，不用猜。 */
console.log(`   工作区根：${RESOLVED.root}`);
console.log(`   记忆目录：${MEMORY_DIR}（tenantId=${TENANT}）`);

let fails = 0;
/**
 * extra 只在**失败时**打印。
 *
 * 早期写法无条件打 extra，导致全绿的报告里混着"失败：源文件被改动"这类
 * 文案 —— 读者分不清到底是断言失败还是附加信息。门禁的输出本身就是证据，
 * 输出自相矛盾的门禁等于没有。
 */
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";

/** 关窗走 SIGKILL：优雅退出会清缓存被沙箱判越界，导致非零退出码掩盖断言结果。 */
const killHard = (app) => {
  try {
    app.process()?.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
};

/** 数源记忆里的 bullet 条数（迁移的实际输入量）。 */
const splitSourceBullets = (text) =>
  String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+\S/.test(l));

const memSnapshot = () => {
  const out = {};
  const walk = (rel) => {
    const p = path.join(MEMORY_DIR, rel);
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      // 目录本身不入快照（否则读成文件会 EISDIR），只递归其内容
      for (const f of fs.readdirSync(p)) walk(path.join(rel, f));
      return;
    }
    out[rel] = fs.readFileSync(p, "utf-8");
  };
  if (fs.existsSync(MEMORY_DIR)) {
    for (const f of fs.readdirSync(MEMORY_DIR)) walk(f);
  }
  return out;
};

const systemPromptOf = () => {
  const body = JSON.parse(fs.readFileSync(DUMP, "utf-8"));
  return (body.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
};

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve("."), "--enable-logging"],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);

/* ── 0. 准备：确认存在通用层与 USER.md ── */
const before = memSnapshot();
check("通用层 MEMORY.md 存在", before["MEMORY.md"] != null);
check("USER.md 存在", before["USER.md"] != null);

await win.evaluate((tenantId) =>
  window.cerebro.start({ tenantId, conversationId: "mem-domain-gate", trust: "partial" }),
  TENANT,
);
await win.waitForTimeout(1000);

/* ── 1. 迁移预演：dryRun 绝不落盘 ── */
const dry = await win.evaluate(() => window.cerebro.memoryMigrate({ dryRun: true }));
check("dryRun 返回计划", dry?.ok === true, dry?.summary ?? dry?.error ?? "");
console.log(`   预演摘要：${dry?.summary}`);
check("dryRun 未写任何文件", JSON.stringify(memSnapshot()) === JSON.stringify(before),
  "dryRun 后磁盘内容发生变化");

/* ── 2. 真迁移：只复制、不覆盖、不删原文件 ── */
const real = await win.evaluate(() => window.cerebro.memoryMigrate({ dryRun: false }));
check("真迁移调用成功", real?.ok === true, `written=${real?.written?.length ?? 0} skipped=${real?.skipped?.length ?? 0}`);
/**
 * 允许"目标已存在 → 跳过"，但要区分两种跳过原因：
 * 重复运行导致的已存在（正常）vs 写入失败（异常）。
 */
const writeFailures = (real?.skipped ?? []).filter((s) => /写入失败/.test(s.reason));
check("无写入失败", writeFailures.length === 0, JSON.stringify(writeFailures));
const after = memSnapshot();
check("原 MEMORY.md 未被删除或修改", after["MEMORY.md"] === before["MEMORY.md"],
  "源文件被改动 —— 只复制不删是硬要求");
/**
 * 「至少产生一个域文件」要允许**源为空**这一合法情形。
 *
 * 骨架化之后（ensureMemorySkeleton），首次使用的 MEMORY.md 里只有一行
 * 注释、零条 bullet。此时迁移正确地返回「源记忆为空，无需迁移」，
 * 不写任何域文件 —— 这是**对的行为**，不是失败。
 *
 * 断言要表达的是"有事实可迁时，必须真的迁出域文件"，所以判据应该是
 * 「源里有没有 bullet」而不是无条件要求产出。否则这个门禁会逼着人去
 * 往 MEMORY.md 里塞假数据才能变绿 —— 那是为了让门禁好看而伪造状态。
 */
const sourceHasBullets = splitSourceBullets(before["MEMORY.md"] ?? "").length > 0;
const producedDomainFiles = Object.keys(after).some((k) => k.startsWith("domains/"));
check(
  "至少产生一个域文件",
  producedDomainFiles || !sourceHasBullets,
  sourceHasBullets ? `源有 ${splitSourceBullets(before["MEMORY.md"]).length} 条事实但未产出域文件` : "",
);

/* ── 3. 域隔离：coding 智能体看不到渗透事实 ── */
/** 造一条渗透域事实，用来验证它不会出现在 coding 的注入里。 */
const pentestMarker = `渗透域标记 ${Date.now()}：nmap 扫描 10.9.9.0/24`;
const pentestFile = path.join(MEMORY_DIR, "domains", "pentest.md");
fs.mkdirSync(path.dirname(pentestFile), { recursive: true });
fs.writeFileSync(pentestFile, `# 渗透域记忆\n\n<!-- 作用域：pentest -->\n\n- ${pentestMarker}\n`);

const codingMarker = `编码域标记 ${Date.now()}：npm run build 前需 cd web`;
const codingFile = path.join(MEMORY_DIR, "domains", "coding.md");
fs.writeFileSync(codingFile, `# 编码域记忆\n\n<!-- 作用域：coding -->\n\n- ${codingMarker}\n`);

/** 切到 coding 域后问一句，抓包看注入了什么。 */
await win.evaluate(() => window.cerebro.setSkillDomains(["coding"]));
await win.waitForTimeout(600);
fs.rmSync(DUMP, { force: true });
await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
await win.waitForTimeout(13000);
check("coding 请求已落盘", fs.existsSync(DUMP));
const sysCoding = systemPromptOf();
check("coding 域事实被注入", sysCoding.includes(codingMarker));
check("渗透域事实**未**被注入（域隔离生效）", !sysCoding.includes(pentestMarker));
check("USER.md 全局注入仍在", /<cerebro-user-profile>/.test(sysCoding));

/* ── 4. 反向对照：切到 pentest 域，渗透事实出现、编码事实消失 ── */
await win.evaluate(() => window.cerebro.setSkillDomains(["pentest"]));
await win.waitForTimeout(600);
fs.rmSync(DUMP, { force: true });
await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
await win.waitForTimeout(13000);
const sysPentest = systemPromptOf();
check("切域后渗透事实被注入", sysPentest.includes(pentestMarker));
check("切域后编码事实**未**被注入", !sysPentest.includes(codingMarker));
check("切域后 USER.md 仍然注入（人的偏好跨域一致）", /<cerebro-user-profile>/.test(sysPentest));

/* ── 5. 清理：删掉本次造的测试域文件，别污染真实记忆 ── */
fs.rmSync(pentestFile, { force: true });
fs.rmSync(codingFile, { force: true });
const finalState = memSnapshot();
check("测试域文件已清理", finalState["domains/pentest.md"] == null && finalState["domains/coding.md"] == null);
check("原 MEMORY.md 全程未被改动", finalState["MEMORY.md"] === before["MEMORY.md"]);

killHard(app);
await app.close().catch(() => undefined);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
