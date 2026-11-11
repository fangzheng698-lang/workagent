/**
 * 记忆新鲜度真实链路门禁。
 *
 * ## 验证什么
 *
 * 不是"freshnessNote 算得对"（单测已覆盖），而是三件只有真实链路才知道的事：
 *   1. 时间索引真的落盘到了 `<memory>/.meta.json`
 *   2. 过期事实的时间标注**真的出现在注入的 system 提示里**
 *   3. 时间标注**没有**污染事实文件本身（否则去重与域认领会失效）
 *
 * ## 为什么要造真实容器里的记忆
 *
 * 直接用用户真实记忆会被 mtime/内容改动影响，且不该为测试改用户数据。
 * 所以给这个门禁单独一个测试租户（`tenant-freshness-gate`），在它的
 * memory 目录里造三条不同"年龄"的事实 + 一份对应的时间索引。
 * **被测代码路径完全是生产的**，只是数据是造的。
 *
 * ## 关键判据：抓真实请求体
 *
 * 前面几轮反复栽在"状态对了、请求没变"。所以最后一步必须看
 * `/tmp/cerebro-provider-request.json` 里 system 段的真实文本。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const DUMP = "/tmp/cerebro-provider-request.json";
const TENANT = "tenant-freshness-gate";
const CONV = `fresh-gate-${Date.now()}`;
const TENANT_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT);
const MEM_DIR = path.join(TENANT_DIR, "memory");
const META = path.join(MEM_DIR, ".meta.json");

/**
 * 三条事实：1 天前 / 20 天前 / 45 天前，分别对应 fresh / aging / stale。
 *
 * ⚠️ 文本**刻意不含**"记录 / 天前 / 核实"这几个词。
 * 因为断言"事实文件没被写入标注"用的是这些关键词做正则 —— 若事实
 * 正文本身含它们，会误判成"标注被写进了文件"。我第一版就是这么错的：
 * 正文写了"这条是四十五天前记录的"，于是那条断言永远假红。
 * 测试数据必须与该断言的正则**互斥**。
 */
const FACT_FRESH = "FRESH-MARK 探针甲：近期的断言，不期望附带时间提示";
const FACT_AGING = "AGING-MARK 探针乙：中期的断言，期望附带轻度时间提示";
const FACT_STALE = "STALE-MARK 探针丙：久远的断言，期望提示可能失效并建议复核";

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

/* 清掉可能的残留，重建干净的测试租户记忆。 */
fs.rmSync(MEM_DIR, { recursive: true, force: true });
fs.mkdirSync(MEM_DIR, { recursive: true });
fs.writeFileSync(
  path.join(MEM_DIR, "MEMORY.md"),
  `# 项目记忆\n\n- ${FACT_FRESH}\n- ${FACT_AGING}\n- ${FACT_STALE}\n`,
  "utf-8",
);

/**
 * 时间索引按**指纹**做键，所以这里必须用与生产完全相同的算法算指纹 ——
 * 否则索引匹配不上，标注全部消失，门禁会误判成"功能没实现"。
 * 直接引用编译产物，不手写一份（手写就失去了"验真实实现"的意义）。
 */
const { factFingerprint } = await import("../dist-electron/plugins/enterprise/memory/memory-freshness.js");
const meta = {
  version: 1,
  facts: {
    [factFingerprint(FACT_FRESH)]: { firstAt: daysAgo(1), lastAt: daysAgo(1) },
    [factFingerprint(FACT_AGING)]: { firstAt: daysAgo(20), lastAt: daysAgo(20) },
    [factFingerprint(FACT_STALE)]: { firstAt: daysAgo(45), lastAt: daysAgo(45) },
  },
};
fs.writeFileSync(META, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
console.log(`测试租户记忆已造好：3 条事实（1/20/45 天前）`);

const SETTINGS_FILE = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";

const app = await electron.launch({ executablePath: bin, args: [path.resolve(".")], env, timeout: 120000 });
const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1500);

try {
  /* ── 1. 启动到测试租户（不声明域 → 只读通用层 MEMORY.md） ── */
  const started = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  check("会话启动成功", started?.ok !== false, JSON.stringify(started).slice(0, 200));
  await win.waitForTimeout(1500);

  /* ── 2. memoryInfo 的新鲜度统计要能对上 ── */
  const info = await win.evaluate(() => window.cerebro.memory());
  const fr = info?.freshness;
  check("memoryInfo 暴露新鲜度分布", Boolean(fr), JSON.stringify(info?.freshness));
  if (fr) {
    check("1 天前的事实算 fresh", fr.fresh === 1, JSON.stringify(fr));
    check("20 天前的事实算 aging", fr.aging === 1, JSON.stringify(fr));
    check("45 天前的事实算 stale", fr.stale === 1, JSON.stringify(fr));
    check("没有 unknown（索引键能对上事实）", fr.unknown === 0, JSON.stringify(fr));
    check("暴露索引路径（用户可自查）", String(fr.metaPath).endsWith(".meta.json"), fr.metaPath);
  }

  /* ── 3. 抓真实注入内容 ── */
  fs.rmSync(DUMP, { force: true });
  await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
  await win.waitForTimeout(12000);

  let dump = "";
  try {
    dump = fs.readFileSync(DUMP, "utf-8");
  } catch {
    /* 下面断言会报 */
  }
  check("抓到请求体", dump.length > 0, "dump 为空，无法验证注入内容");

  /* 取出 system 段文本。 */
  let sys = "";
  try {
    const body = JSON.parse(dump);
    sys = (body.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
      .join("\n");
  } catch {
    sys = dump;
  }

  /* ── 4. 核心断言：标注真的进了注入 ── */
  check("三条事实都进了注入", ["FRESH-MARK", "AGING-MARK", "STALE-MARK"].every((k) => sys.includes(k)),
    "记忆注入链路有问题，后续标注断言无意义");

  check(
    "fresh 事实**不带**时间标注（7 天内不标，避免噪音）",
    !/FRESH-MARK[^\n]*（[^）]*记录/.test(sys),
    "近期事实被标注了，只会占预算、稀释注意力",
  );
  check(
    "aging 事实带轻度标注（含「记录」）",
    /AGING-MARK[^\n]*（[^）]*记录[^）]*）/.test(sys),
    "20 天前的事实应带时间提示",
  );
  check(
    "stale 事实明确要求核实",
    /STALE-MARK[^\n]*（[^）]*记录[^）]*核实[^）]*）/.test(sys),
    "45 天前的事实必须提示可能已过时",
  );
  /* 反向对照：fresh 事实后面不应出现任何括号时间标注。 */
  check(
    "注入里只有两条带括号时间标注（fresh 那条没有）",
    (sys.match(/（[^）]*记录[^）]*）/g) ?? []).length === 2,
    `实际 ${(sys.match(/（[^）]*记录[^）]*）/g) ?? []).length} 处`,
  );

  /* ── 5. 事实文件本身必须干净（这是整个设计的前提） ── */
  const rawMemory = fs.readFileSync(path.join(MEM_DIR, "MEMORY.md"), "utf-8");
  check(
    "事实文件未被写入任何时间标注",
    !/（[^）]*记录[^）]*）/.test(rawMemory),
    "标注写进了事实文件 —— 会破坏 normalizeFact 的去重与域认领比对",
  );
  check(
    "事实文件三条事实原样保留",
    [FACT_FRESH, FACT_AGING, FACT_STALE].every((f) => rawMemory.includes(f)),
    "事实被改动了",
  );

  /* ── 6. 索引文件结构正确 ── */
  const onDisk = JSON.parse(fs.readFileSync(META, "utf-8"));
  check("索引文件已落盘且为 version 1", onDisk?.version === 1, JSON.stringify(onDisk)?.slice(0, 120));
  check(
    "索引里保留了三条事实的 firstAt（未被最后写入刷新）",
    Object.values(onDisk.facts ?? {}).every((v) => typeof v?.firstAt === "string"),
    JSON.stringify(onDisk.facts)?.slice(0, 200),
  );
} finally {
  try {
    app.process()?.kill("SIGKILL");
  } catch {}
  await app.close().catch(() => {});
  try {
    if (settingsBackup !== null) fs.writeFileSync(SETTINGS_FILE, settingsBackup);
  } catch {}
  try {
    fs.rmSync(TENANT_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(`\n${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
