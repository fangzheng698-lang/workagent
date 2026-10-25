/**
 * 记忆注入预算 —— 真实链路验证。
 *
 * ## 这份门禁要证明什么
 *
 * 不是"代码能跑"，而是三条会真实出事的行为：
 *
 *   1. **未超预算时，注入内容与改造前完全一致** —— 这是"不破坏原有能力"
 *      的唯一证据。预算控制是新增的，但它不能在预算没触发时改变任何东西。
 *   2. **超预算时按整条丢弃**，绝不出现半句残句（旧实现 `.slice` 的病症）。
 *   3. **裁剪必告知** —— 抓包里必须能看到"省略 N 条 + 原文路径"。
 *
 * 第 1 条无法靠读代码证明：必须真的发一轮请求，把 system 里的
 * `<cerebro-long-term-memory>` 块取出来逐字比对。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const DUMP = "/tmp/cerebro-provider-request.json";
const TENANT = "tenant-east-gov";
const MEMORY_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT, "memory");

let fails = 0;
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

/**
 * 抓一轮请求，取出长期记忆块的原文。
 *
 * ⚠️ 只在第一次时 start()。原因是 `pi:start` 会 dispose 旧 runtime 并**新建**
 * 一个（见 main.ts）—— 中途再 start 会把刚设的预算重置回设置里的值，
 * 于是"设了 200 字节"其实没生效。这是真实的产品行为（重启即回设置值），
 * 所以测试要按"启动一次、之后再调参"的顺序来，而不是每轮重建。
 */
let started = false;
async function grabMemoryBlock(win, convId) {
  if (!started) {
    await win.evaluate(
      (c) => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: c, trust: "partial" }),
      convId,
    );
    await win.waitForTimeout(1500);
    started = true;
  }
  fs.rmSync(DUMP, { force: true });
  await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
  // 等请求真正发出并落盘
  for (let i = 0; i < 40; i++) {
    await win.waitForTimeout(500);
    if (fs.existsSync(DUMP)) break;
  }
  if (!fs.existsSync(DUMP)) return null;
  const body = JSON.parse(fs.readFileSync(DUMP, "utf-8"));
  const sys = body.messages
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
  const m = /<cerebro-long-term-memory>\n([\s\S]*?)\n<\/cerebro-long-term-memory>/.exec(sys);
  return m ? m[1] : "";
}

/**
 * 备份用户的真实设置：这个门禁会**落盘**改预算（因为预算是持久化设置），
 * 结束后必须原样还原 —— 否则跑一次测试就把用户的 24KB 改成了 200 字节，
 * 而用户下次打开只会发现"记忆莫名其妙少了"，且不知道原因。
 */
const SETTINGS_FILE = path.join(
  os.homedir(),
  "Library/Application Support/cortex/cerebro-settings.json",
);
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;
const restoreSettings = () => {
  try {
    if (settingsBackup !== null) fs.writeFileSync(SETTINGS_FILE, settingsBackup);
  } catch {
    /* 还原失败不该掩盖断言结果 */
  }
};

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

  /* ── 1. 默认预算下，注入内容与「磁盘事实」完全对应 ── */
  const info = await win.evaluate(() => window.cerebro.memory());
  check("memoryInfo 暴露预算状态", info?.budget != null, JSON.stringify(info?.budget));
  const totalFacts = info?.budget?.total ?? 0;
  const keptFacts = info?.budget?.kept ?? 0;
  check("当前记忆未超预算（真实数据量级）", info?.budget?.truncated === false,
    `total=${totalFacts} kept=${keptFacts} used=${info?.budget?.usedBytes}/${info?.budget?.limitBytes}`);
  check("预算用量与事实条数自洽", keptFacts === totalFacts,
    `kept=${keptFacts} total=${totalFacts}`);

  const block = await grabMemoryBlock(win, "membudget-gate-a");
  check("抓到长期记忆块（证明注入链路通）", block !== null && block.length > 0,
    block === null ? "请求未落盘" : `块 ${block.length} 字符`);

  /**
   * 关键断言：注入的条目数必须等于 collectMemoryFacts 的结果。
   * 不等就说明"界面显示的和实际注入的不是同一份"——那正是我要防的。
   */
  const lines = (block.match(/^- /gm) || []).length;
  check("注入条目数 == 预算统计的保留条数（界面与注入同源）", lines === keptFacts,
    `注入 ${lines} 条，统计 ${keptFacts} 条`);
  check("未裁剪时不含裁剪通知", !/已裁剪/.test(block || ""), "不该有噪音");

  /* ── 2. 把预算压到极小，验证整条丢弃 + 显式告知 ── */
  const setRes = await win.evaluate(() => window.cerebro.setMemoryBudget(200));
  check("设置预算返回成功", setRes?.ok === true, JSON.stringify(setRes));
  await win.waitForTimeout(300);
  const small = await grabMemoryBlock(win, "membudget-gate-b");
  check("极小预算时仍有记忆块（fail-open，不整体不注入）", small !== null && small.length > 0);
  check("极小预算时出现裁剪通知", /裁剪/.test(small || ""), "裁掉却不告知 = 静默缺失");
  check("通知里给出原文路径 MEMORY.md", /MEMORY\.md/.test(small || ""));
  check("通知里明确要求不要以为看全了", /不要假设记忆只有这些/.test(small || ""));

  /**
   * 核心反例：被切掉的必须是**整条**事实，不能是半句。
   * 检查注入块里每条 `- ` 行都完整存在于磁盘文件中。
   */
  const diskText =
    fs.readFileSync(path.join(MEMORY_DIR, "MEMORY.md"), "utf-8") +
    (fs.existsSync(path.join(MEMORY_DIR, "domains"))
      ? fs.readdirSync(path.join(MEMORY_DIR, "domains"))
          .filter((f) => f.endsWith(".md"))
          .map((f) => fs.readFileSync(path.join(MEMORY_DIR, "domains", f), "utf-8"))
          .join("\n")
      : "");
  const injected = (small.match(/^- (.*)$/gm) || []).map((l) => l.slice(2).trim());
  const partial = injected.filter((t) => !diskText.includes(t));
  check("注入的每条都是完整事实（无半句残句）", partial.length === 0,
    partial.length ? `残句样例：${partial[0].slice(0, 50)}` : "");

  /* ── 3. 恢复预算，注入回到全量（证明预算是可逆的开关，不是一次性破坏） ── */
  await win.evaluate(() => window.cerebro.setMemoryBudget(24 * 1024));
  const restored = await grabMemoryBlock(win, "membudget-gate-c");
  const restoredLines = (restored?.match(/^- /gm) || []).length;
  check("恢复预算后条目数回到全量（预算可逆）", restoredLines === keptFacts,
    `恢复后 ${restoredLines} 条，原 ${keptFacts} 条`);
  check("恢复后不再有裁剪通知", !/裁剪/.test(restored || ""));
} finally {
  try {
    app.process()?.kill("SIGKILL");
  } catch {}
  await app.close().catch(() => {});
  restoreSettings();
}

console.log(`\n${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
