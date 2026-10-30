/**
 * 压缩后重读的真实链路门禁。
 *
 * ## 验证什么
 *
 * 不是"planFileRecall 算得对"（单测已覆盖），而是：
 *   压缩真的成功后 → 重读真的执行了 → 内容真的进了上下文。
 *
 * ## 为什么必须用 mock 网关
 *
 * 真实网关对摘要请求一律 502 / 400001（实测，见 commit d1e28b0）。
 * 摘要失败就不会有 `compaction_end`，重读逻辑根本没机会跑。所以这里
 * 起一个只回固定摘要的本地 mock 网关（127.0.0.1，随机端口），
 * 通过 CEREBRO_LLM_BASE_URL 指过去。**重读的文件是磁盘上真实的**，
 * 只有摘要是 mock 的 —— 这样才既跑得通、又没伪造被测逻辑。
 *
 * ## 断言里最重要的一条
 *
 * "注入内容真的在下一轮请求里出现了"。前几轮反复栽在
 * "状态对了、请求没变"：recallInfo 显示 injected=true，但请求里没有。
 * 所以最后一步必须抓真实请求体，在 messages 里找到
 * `<post-compaction-file-state>`。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { startMockGateway } from "./lib/mock-gateway.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const DUMP = "/tmp/cerebro-provider-request.json";
const TENANT = "tenant-east-gov";
const STAMP = Date.now();
const CONV = `recall-gate-${STAMP}`;
const CONV_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT, "_conversations", CONV);

const SETTINGS_FILE = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;

/* ── 准备真实文件：一个小的、一个巨大的（后者必须被跳过） ── */
const SMALL = path.join(CONV_DIR, "small-target.md");
const HUGE = path.join(CONV_DIR, "huge-target.txt");
fs.mkdirSync(CONV_DIR, { recursive: true });
fs.writeFileSync(
  SMALL,
  "# 小文件\n\n本文件用于验证重读：内容应当出现在压缩后的上下文里。\n标记：RECALL-SMALL-OK\n",
  "utf-8",
);
fs.writeFileSync(HUGE, "BIG\n".repeat(30_000), "utf-8"); // 120KB，远超单文件上限
console.log(`准备文件：small=${fs.statSync(SMALL).size}B  huge=${fs.statSync(HUGE).size}B`);

const gw = await startMockGateway();
console.log(`mock 网关已启动：${gw.baseUrl}`);

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";
/* 把网关指向 mock：摘要与普通对话都走它，链路才完整。 */
/**
 * 只覆盖 baseUrl 和 key，**不动 model**。
 *
 * 原因（实测）：`pi.registerProvider` 注册的模型清单来自运行时构造时的
 * `gw.model`，而报错显示 provider "baizhi" 里只有 deepseek-v4-flash ——
 * 说明模型清单不是我这层能随便替换的（注册时机早于环境变量生效，
 * 或另有 models.json 参与）。
 *
 * 与其去改注册链路（会碰生产逻辑），不如让 mock 网关**冒充现有模型 id**：
 * 请求发到 mock，模型名仍是 deepseek-v4-flash，SDK 认这个 id 就不会拒。
 * 这样被测的业务代码一行都不用改。
 */
env.CEREBRO_LLM_BASE_URL = gw.baseUrl;
env.CEREBRO_LLM_API_KEY = "mock-key";

const app = await electron.launch({ executablePath: bin, args: [path.resolve(".")], env, timeout: 120000 });
const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1500);

try {
  const started = await win.evaluate(
    (c) => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: c, trust: "full" }),
    CONV,
  );
  check("会话启动成功（mock 网关）", started?.ok !== false, JSON.stringify(started).slice(0, 220));
  await win.waitForTimeout(2000);

  /* ── 0. 基线：还没压缩时 recallInfo 为空 ── */
  const before = await win.evaluate(() => window.cerebro.compactRecall());
  check("压缩前 recallInfo 为 null（没有凭空记录）", before === null, JSON.stringify(before)?.slice(0, 120));

  /* ── 1. 让模型真的读这两个文件（SDK 靠 read 调用收集 readFiles） ── */
  await win.evaluate(
    (files) =>
      window.cerebro.prompt(
        `请用 read 工具读取这两个文件的全文（不要总结）：\n1) ${files.small}\n2) ${files.huge}`,
      ),
    { small: SMALL, huge: HUGE },
  );
  await win.waitForTimeout(20000);

  const bd = await win.evaluate(() => window.cerebro.contextBreakdown());
  check("已产生工具调用（read 记录才会进 readFiles）", (bd?.toolResultCount ?? 0) >= 2, `工具结果 ${bd?.toolResultCount}`);

  /* ── 1b. 垫足上下文，让 compact 能切出可摘要段 ──
   *
   * ## 为什么必须垫
   *
   * `prepareCompaction` 只在「切出可摘要段」非空时返回结果，否则
   * compact() 直接抛 "Nothing to compact (session too small)"。
   * 切点由 keepRecentTokens（默认 20000）决定：最近 20k token 原样保留，
   * 能被摘要的只有更早的部分。
   *
   * ## 口径（踩过两次的坑）
   *
   * SDK 的 estimateTokens = ceil(chars / 4)，**只算消息内容**。所以要越过
   * 20000 保留区，需要 8 万字符以上。界面的 contextBreakdown 是 chars/2.2
   * 再等比缩放，与它差近一倍 —— 按界面数字估会一直 too small。
   *
   * 这里每轮贴 ~3.5 万字符、连贴 4 轮 ≈ 14 万字符 ≈ 3.5 万 tok，留足余量。
   * 轮数也要够：切点只能落在 user/assistant 这类可切消息上。
   */
  const fillerLine = "[filler] 背景资料占位文本，用于构造上下文体积；";
  const fillerBlock = Array.from(
    { length: Math.ceil(35000 / fillerLine.length) },
    (_, i) => `${fillerLine}行 ${i}。`,
  ).join("\n");

  for (let i = 0; i < 4; i += 1) {
    await win.evaluate(
      (text) => window.cerebro.prompt(`以下是背景资料，请只回「已收到」：\n${text}`),
      fillerBlock,
    );
    /* 每轮必须等模型回完，否则会被合并进同一轮，可切点变少。 */
    await win.waitForTimeout(12000);
  }

  /**
   * 上下文体量自检 —— 但它**不作为成败判据**。
   *
   * ## 为什么不用它判失败（实测教训）
   *
   * `contextBreakdown` 的 total 来自 SDK 内部维护的 usage，而 mock 网关回的
   * usage 与真实 tokenizer 无关，这里永远显示 200 tok。按它判失败会让
   * 门禁长期假红，然后被人关掉 —— 那比没门禁更糟。
   *
   * ## 真正的判据是下一句
   *
   * 压缩成功与否由 `compact()` 的返回值和 recallInfo 决定（它们是业务事实），
   * 体量只是辅助观察。所以这里只打印，不计数。
   */
  const bd2 = await win.evaluate(() => window.cerebro.contextBreakdown());
  console.log(
    `   ⓘ 界面统计 ${bd2?.total ?? "?"} tok / ${bd2?.messageCount ?? "?"} 条消息` +
      `（mock 网关回的 usage 与真实 tokenizer 无关，此数字仅供观察）`,
  );
  check("可切消息足够多（切点能落到更早轮次）", (bd2?.messageCount ?? 0) >= 6, `消息数 ${bd2?.messageCount}`);

  /* ── 2. 真实触发压缩（mock 网关能回摘要，所以这次会成功） ── */
  const cr = await win.evaluate(() => window.cerebro.compact());
  check("压缩成功（mock 摘要）", cr?.ok === true, JSON.stringify(cr).slice(0, 260));
  await win.waitForTimeout(3000);

  /* ── 3. 重读真的执行了 ── */
  const rec = await win.evaluate(() => window.cerebro.compactRecall());
  /**
   * 注意这里必须同时看 `injected`，不能只看"记录存在"。
   *
   * 实测踩过：压缩失败（too small）时也会留下一条记录，内容为
   * 「本次压缩没有记录任何文件操作」。只判 `rec !== null` 会把失败
   * 当成成功 —— 这正是「状态对、请求没变」那类坑的另一种形态。
   */
  check(
    "留下重读记录且确实注入成功",
    rec !== null && rec.injected === true,
    rec ? `injected=${rec.injected} error=${rec.error ?? "-"}` : "无记录",
  );
  if (rec) {
    check(
      "小文件被选中（真实存在的可读文件）",
      rec.picked.some((p) => p.includes("small-target.md")),
      `picked=${JSON.stringify(rec.picked)}`,
    );
    check(
      "大文件被跳过且给出原因（120KB 远超单文件上限）",
      rec.skipped.some((s) => s.path.includes("huge-target.txt")),
      `skipped=${JSON.stringify(rec.skipped)}`,
    );
    check(
      "重读占用没有超过预算（不能把压缩效果吃回去）",
      rec.estimatedTokens <= rec.budgetTokens,
      `实占 ${rec.estimatedTokens} / 预算 ${rec.budgetTokens}`,
    );
    console.log(`   ⓘ 重读 ${rec.picked.length} 个、跳过 ${rec.skipped.length} 个、约 ${rec.estimatedTokens} tok`);
  }

  /* ── 4. 最关键：内容真的进了下一轮请求 ──
   *
   * 不看 recallInfo（它可能只是记了个数），看真实请求体。
   * 这正是前几轮反复栽的那个坑：状态对了、请求没变。
   */
  fs.rmSync(DUMP, { force: true });
  await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
  await win.waitForTimeout(12000);

  let dumpText = "";
  try {
    dumpText = fs.readFileSync(DUMP, "utf-8");
  } catch {
    /* 没抓到就是失败，下面断言会报 */
  }
  check("抓到压缩后的下一轮请求", dumpText.length > 0, "dump 为空");
  check(
    "请求里出现 post-compaction-file-state 块（注入真的生效）",
    dumpText.includes("post-compaction-file-state"),
    "recallInfo 说注入成功，但请求里没有 —— 这就是「状态对、请求没变」",
  );
  check(
    "注入块里含小文件正文（是内容而不只是路径）",
    dumpText.includes("RECALL-SMALL-OK"),
    "只注入了路径或元数据，模型拿不到实际内容",
  );
  /*
   * 只检查**注入块内部**没有大文件内容。
   *
   * 不能拿整个 dumpText 判断：模型第一轮真的 read 过 huge 文件（门禁让它读的），
   * 那条 tool result 就带着 BIG 内容留在历史里 —— 那是用户指令的正当产物，
   * 不是"注入块把大文件塞进去"。实测 JSON 转义后恰好在全 dump 上误判。
   */
  const blockMatch = /<post-compaction-file-state>[\s\S]*?<\/post-compaction-file-state>/.exec(dumpText);
  const blockText = blockMatch ? blockMatch[0] : "";
  check(
    "注入块没有把大文件塞进去（预算与单文件上限都生效）",
    blockText !== "" && !blockText.includes("BIG\nBIG\nBIG") && !blockText.includes("huge-target"),
    blockText === "" ? "注入块未找到" : "大文件被注入，预算失效",
  );
} finally {
  try {
    app.process()?.kill("SIGKILL");
  } catch {}
  await app.close().catch(() => {});
  await gw.close();
  try {
    if (settingsBackup !== null) fs.writeFileSync(SETTINGS_FILE, settingsBackup);
  } catch {}
  try {
    fs.rmSync(CONV_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(`\nmock 网关共收到 ${gw.received.length} 个请求`);
console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
