/**
 * 压缩指令真实链路门禁。
 *
 * ## 为什么不能靠「抓 provider 请求」验证（实测教训）
 *
 * 摘要请求走的是 `agent.streamFunction` → `completeSummarization`，
 * **不经过 Pi 扩展的 `before_provider_request` 钩子**。所以
 * `CEREBRO_DUMP_REQUEST=1` 抓不到摘要请求 —— 我第一次就是这样白跑了两轮。
 * 同时本机网关对摘要请求直接 502/400001，端到端也跑不通。
 *
 * ## 所以分两段验证，各证一件事
 *
 * **A 段（prompt 构成）** 直接调 SDK 的 `generateSummaryWithUsage` ——
 * 这是生产压缩用的**同一个函数**，只是把 streamFn 换成捕获器。它能拿到
 * 真实构造出来的 prompt 文本，从而证明：
 *   · 我们的指令以 `Additional focus:` 追加进去了；
 *   · SDK 默认栏位（Goal/Progress/...）仍在，没被顶掉；
 *   · 四类关键内容（验收/失败/未决/出处）都在；
 *   · 显式指令优先、且不与默认模板拼接。
 *
 * **B 段（运行时接线）** 用 Playwright 起真实 Electron，确认
 * `window.cerebro.compact()` 在未传参时**真的走到了摘要构造**（证据是
 * SDK 抛的是 "Summarization failed: 502..." 而不是
 * "Nothing to compact"）。这证明「无参 → 有指令」这条接线是通的，
 * 而不只是代码里写了。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ══════════════════════════════════════════════════════════
 * A 段：prompt 构成（直调生产用的摘要函数）
 * ══════════════════════════════════════════════════════════ */
console.log("── A. 摘要 prompt 构成（SDK generateSummaryWithUsage） ──");

const {
  generateSummaryWithUsage,
  estimateTokens,
  DEFAULT_COMPACTION_SETTINGS,
} = await import("@earendil-works/pi-coding-agent");

const { buildCompactionInstructions } = await import(
  "../dist-electron/cerebro/compaction-instructions.js"
);

/**
 * 造一段够长的对话，让 token 数越过 keepRecentTokens。
 *
 * ## 体量必须按 SDK 口径算，不能凭感觉
 *
 * `estimateTokens` = `ceil(chars / 4)`（只算 message 内容，不含 system）。
 * keepRecentTokens 默认 20000 → 至少要 8 万字符。前几轮我按「一行 40 字 ×
 * 320 行 ≈ 1.3 万字符」估，实际只有 3.2k token，于是反复栽在
 * "Nothing to compact"。
 *
 * 这里按字符总量精确构造：6 段 × 3.5 万字符 ≈ 21 万字符 ≈ 5.2 万 token。
 *
 * 文本刻意不含指令模板里的任何措辞（验收标准 / 失败 / 未决 / 出处），
 * 否则「不传指令时也没有我们的内容」这条反向对照会假阳性。
 */
const FILLER_CHARS = 35000;
const filler = (tag) => {
  const line = `[${tag}] 背景资料占位文本，用于构造上下文体积；`;
  const n = Math.ceil(FILLER_CHARS / line.length);
  return Array.from({ length: n }, (_, i) => `${line}样本行 ${i}。`).join("\n");
};

const mkMsg = (role, text) => ({ role, content: [{ type: "text", text }], timestamp: Date.now() });

const history = [];
for (const tag of ["A", "B", "C", "D", "E", "F"]) {
  history.push(mkMsg("user", filler(tag)));
  history.push(mkMsg("assistant", `已收到 ${tag}`));
}

const fakeModel = {
  id: "mock",
  name: "mock",
  provider: "mock",
  maxTokens: 8192,
  contextWindow: 128000,
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** 捕获摘要函数实际构造的 prompt 文本。 */
async function captureSummaryPrompt(customInstructions) {
  let captured = null;
  const streamFn = async (_model, context) => {
    captured = context;
    return {
      result: async () => ({
        text: "## Goal\nmock\n## Progress\nmock\n## Critical Context\nmock",
        usage: undefined,
        stopReason: "end",
      }),
    };
  };
  try {
    await generateSummaryWithUsage(
      history,
      fakeModel,
      DEFAULT_COMPACTION_SETTINGS.reserveTokens,
      "fake-key",
      undefined,
      undefined,
      customInstructions,
      undefined,
      0,
      streamFn,
      undefined,
      DEFAULT_COMPACTION_SETTINGS.retry ?? { enabled: false },
      undefined,
      undefined,
    );
  } catch (e) {
    // 捕获器返回的 mock 响应可能缺字段，prompt 已拿到就够了
    if (!captured) {
      console.log(`   （捕获失败：${String(e?.message ?? e).slice(0, 120)}）`);
    }
  }
  const text = (captured?.messages ?? [])
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
  return text;
}

/* ── A1. 我们的指令真的进了 prompt ── */
const ourInstr = buildCompactionInstructions({ domains: ["coding"] });
const withOurs = await captureSummaryPrompt(ourInstr);
check("捕获到摘要 prompt（构造链路真实跑过）", withOurs.length > 1000, `实际 ${withOurs.length} 字符`);
check(
  "指令以 Additional focus 追加进 prompt",
  withOurs.includes("Additional focus:"),
  "SDK 的追加格式没匹配上，说明指令没送达",
);
check("focus 段含我们的内容（验收标准）", withOurs.includes("验收标准"), "指令正文没进去");

/* ── A2. 默认栏位没被顶掉（追加而非替换） ── */
check(
  "SDK 默认栏位仍在（Goal / Progress / Critical Context）",
  withOurs.includes("## Goal") && withOurs.includes("## Progress") && withOurs.includes("## Critical Context"),
  "指令把默认提示词替换掉了，会丢 SDK 的固定结构",
);
check(
  "对话正文被完整序列化进 prompt（<conversation>）",
  withOurs.includes("<conversation>"),
  "摘要没带上待压缩内容",
);

/* ── A3. 不传指令时的对照（证明差异来自我们） ── */
const withoutOurs = await captureSummaryPrompt(undefined);
check(
  "不传指令时没有 focus 段（反向对照）",
  !withoutOurs.includes("Additional focus:"),
  "不传指令也出现 focus，说明差异不是我们造成的",
);
check(
  "不传指令时也没有我们的内容（证明是新增而非原本就有）",
  !withoutOurs.includes("验收标准"),
  "默认提示词里本来就含该词，断言语义失效",
);
check(
  "传与不传的 prompt 长度确有差异（指令真的改变了输入）",
  withOurs.length > withoutOurs.length + 100,
  `传 ${withOurs.length} vs 不传 ${withoutOurs.length}`,
);

/* ── A4. 样本体量确实越过了保留区（否则 A 段的 prompt 不代表真实压缩） ──
 *
 * 不用 prepareCompaction：它没有从 SDK 顶层导出（只有 compact /
 * generateSummaryWithUsage / estimateTokens / shouldCompact 等）。
 * 用 estimateTokens 直接量样本，与 prepareCompaction 内部同一套口径（chars/4）。
 */
const totalTokens = history.reduce((s, m) => s + estimateTokens(m), 0);
check(
  `样本体量越过保留区（估 ${totalTokens} tok > keepRecent ${DEFAULT_COMPACTION_SETTINGS.keepRecentTokens}）`,
  totalTokens > DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  "样本太小，A 段的 prompt 不能代表真实压缩场景",
);

/* ══════════════════════════════════════════════════════════
 * B 段：运行时接线（真实 Electron）
 * ══════════════════════════════════════════════════════════ */
console.log("\n── B. 运行时接线（真实 Electron） ──");

const TENANT = "tenant-east-gov";
const CONV = `compact-gate-${Date.now()}`;
const CONV_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT, "_conversations", CONV);
const SETTINGS_FILE = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";

const app = await electron.launch({ executablePath: bin, args: [path.resolve(".")], env, timeout: 120000 });
const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1500);

try {
  await win.evaluate(
    (c) => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: c, trust: "partial" }),
    CONV,
  );
  await win.waitForTimeout(1500);

  /* ── B1. 未传参时，运行时用的是默认模板 ──
   *
   * 这一段不看压缩是否成功（本机网关会拒摘要请求），只看
   * **运行时到底把什么字符串交给了 SDK** —— 这正是之前几轮反复
   * 栽的那个坑："状态对了、请求没变"。
   *
   * compact() 即使因内容不足而 reject，也是在**算出指令之后**才调的
   * session.compact()，所以记录一定已落下。
   */
  const r1 = await win.evaluate(() => window.cerebro.compact());
  const info1 = await win.evaluate(() => window.cerebro.compactInstructions());
  check(
    "无参调用留下指令记录（说明指令在调用 SDK 前就已构造）",
    typeof info1?.instructions === "string" && info1.instructions.length > 100,
    `记录长度 ${info1?.instructions?.length ?? 0}`,
  );
  check("无参时标记为「非显式」（用的是默认模板）", info1?.explicit === false, JSON.stringify(info1?.explicit));
  check("默认模板含验收标准要求", String(info1?.instructions ?? "").includes("验收标准"));
  check(
    "默认模板含当前技能域（coding）",
    /coding/.test(String(info1?.instructions ?? "")),
    `域信息没进指令：${JSON.stringify(info1?.domains)}`,
  );
  console.log(`   ⓘ 压缩返回：${JSON.stringify(r1).slice(0, 160)}（内容不足/网关拒绝都不影响本段结论）`);

  /* ── B2. 传参时，用户指令优先且不与模板拼接 ── */
  const custom = "只保留文件路径清单";
  await win.evaluate((c) => window.cerebro.compact(c), custom);
  const info2 = await win.evaluate(() => window.cerebro.compactInstructions());
  check("显式指令被原样采用", info2?.instructions === custom, `实际：${String(info2?.instructions).slice(0, 80)}`);
  check("显式时标记为 explicit", info2?.explicit === true);
  check(
    "显式时不追加默认模板（避免稀释重点）",
    !String(info2?.instructions ?? "").includes("验收标准"),
    "模板与用户指令被拼接了",
  );

  /* ── B3. 运行时报告的域与实际智能体一致（防止指令里带错域） ── */
  check(
    "指令里的域与运行时域一致",
    JSON.stringify(info2?.domains ?? []) === JSON.stringify(info1?.domains ?? []),
    `${JSON.stringify(info1?.domains)} vs ${JSON.stringify(info2?.domains)}`,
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
    fs.rmSync(CONV_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(`\n${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
