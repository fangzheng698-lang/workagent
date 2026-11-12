/**
 * 上下文预算自适应真实链路门禁。
 *
 * ## 验证什么（这里只验纯逻辑验不到的）
 *
 * 单测已经覆盖了算术（128k 等于默认值、小窗口不出负数、预算随余量变）。
 * 剩下三件事**只有真实运行时才知道**：
 *
 *   1. 我算出的 `reserveTokens/keepRecentTokens` **真的进入了 SDK 的判定**
 *      —— 也就是 `settingsManager` 注入生效了，而不是算完丢在一边。
 *      这是本类需求最容易翻车的地方："数字算对了，但 SDK 没用上"。
 *   2. `settingsManager` 用的是 inMemory，**没有写用户的全局设置文件**
 *      （否则换个模型后旧值残留，且影响用户在别处打开的 Pi）。
 *   3. `contextBudget()` 报告的值与 SDK 自己读到的值一致
 *      （两边各算一套必然漂移，症状是界面说 11 万才压、实际 9 万就压）。
 *
 * ## 为什么能直接问 SDK
 *
 * `session.settingsManager.getCompactionSettings(session.model)` 是 SDK
 * **判定压缩时用的同一个方法**。直接拿它的返回值和我的计划比对，
 * 比"读回来自己再算一遍"强得多 —— 后者只能证明我算得对，不能证明
 * 我的值被采纳了。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { startMockGateway } from "./lib/mock-gateway.mjs";
/**
 * 期望值由**同一套算术**推导，而不是另抄一份魔数。
 *
 * 见下面 §2 的说明：128k 窗口下它精确等于 SDK 默认的 16384/20000，
 * 窗口变了期望值也随之变 —— 这正是我们要的（验的是"算对了没"，
 * 不是"是不是恰好等于某个数字"）。
 *
 * 用 esbuild 打包成 ESM 再 import（与 verify-memory-recall 同一手法，
 * AGENTS.md §7）：Node 不能直接加载 .ts。
 */
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";

const _planTmp = mkdtempSync(path.join(os.tmpdir(), "verify-budget-plan-"));
const _planOut = path.join(_planTmp, "context-budget.mjs");
await build({
  entryPoints: ["electron/core/context-budget.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: _planOut,
  logLevel: "silent",
});
const { planCompactionSettings } = await import(`file://${_planOut}`);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const TENANT = "tenant-budget-gate";
const CONV = `budget-gate-${Date.now()}`;
const TENANT_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT);

const SETTINGS_FILE = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;

/** 用户全局 Pi 设置里压缩段的快照（用来证明我们没动它）。 */
const PI_SETTINGS = path.join(os.homedir(), ".pi", "agent", "settings.json");
const piBefore = fs.existsSync(PI_SETTINGS) ? fs.readFileSync(PI_SETTINGS, "utf-8") : null;

fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(TENANT_DIR, { recursive: true });

/**
 * 造两个真实文件（一个小的、一个大的），用于验证重读预算真的在起限制作用。
 *
 * 必须是真的磁盘文件：重读逻辑会 `readFileSync` 它们。只有摘要是 mock 的
 * —— 这样既跑得通链路，又没有伪造被测逻辑。
 */
const CONV_DIR = path.join(TENANT_DIR, "_conversations", CONV);
fs.mkdirSync(CONV_DIR, { recursive: true });
const SMALL = path.join(CONV_DIR, "budget-small.md");
const BIG = path.join(CONV_DIR, "budget-big.txt");
fs.writeFileSync(SMALL, "# 小文件\n\nBUDGET-SMALL-MARK 用于验证重读内容真的进了上下文。\n", "utf-8");
/* 约 120KB：超过任何档位的单文件上限，必须被跳过 */
fs.writeFileSync(BIG, "BUDGET-BIG ".repeat(11_000), "utf-8");

/**
 * mock 网关：真实网关对摘要请求一律 502/400001，压缩不会成功，
 * `compaction_end` 不触发，重读预算就没机会跑（第一版门禁正是因此
 * 报"本次尚未发生压缩，无数据"，等于这一半没验）。
 */
const gw = await startMockGateway();
console.log(`mock 网关已启动：${gw.baseUrl}`);

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
/**
 * 指向 mock 网关：**不覆盖 model**。
 *
 * 实测（见 verify-compaction-recall.mjs 里的说明）：provider 注册的模型
 * 清单来自运行时构造时的 gw.model，改环境变量里的 model 会让 SDK 报
 * "provider 里找不到该模型"。所以让 mock **冒充现有模型 id**，
 * 请求发到 mock、模型名仍是原来那个，业务代码一行都不用改。
 */
env.CEREBRO_LLM_BASE_URL = gw.baseUrl;
env.CEREBRO_LLM_API_KEY = "mock-key";

const app = await electron.launch({ executablePath: bin, args: [path.resolve(".")], env, timeout: 120000 });
const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1500);

try {
  const ok = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  check("会话启动成功", ok?.ok !== false, JSON.stringify(ok).slice(0, 200));
  await win.waitForTimeout(2000);

  /* ── 1. 运行时自己报告了预算（可解释） ── */
  const info = await win.evaluate(() => window.cerebro.contextBudget());
  check("暴露 window", typeof info?.window === "number" && info.window > 0, JSON.stringify(info)?.slice(0, 160));
  check("暴露压缩阈值", Boolean(info?.compaction), JSON.stringify(info)?.slice(0, 200));

  const budgetWindow = info?.window ?? 0;
  const comp = info?.compaction;
  /**
   * 模型自己声明的窗口 —— 判据的对照物。
   *
   * 直接取 contextBudget() 透出的 `declaredWindow`，**不要再去调
   * `snapshot()`**：本门禁已经调过一次了，第二次拿到的 tools/model 会是空
   * （实测 model.contextWindow=0），于是期望值按 0 推导，三条断言全红 ——
   * 而功能其实完全正常。这个坑和抓包门禁里"二次 snapshot 覆盖"同源。
   */
  const declaredWindow = typeof info?.declaredWindow === "number" ? info.declaredWindow : 0;

  if (comp) {
    /*
     * 与注册时写明的 contextWindow 一致性。
     *
     * ⚠️ 不要写死 128000（2026-11-12 修正）。
     *
     * 原断言是 `budgetWindow === 128_000`，理由是"当前 provider 注册的是
     * 128000"。但模型是可切换的 —— 现在跑 deepseek-flash，窗口 1,000,000。
     * 于是这条门禁在换模型后**必然红**，而功能完全正常。它的失败信息
     * 还会顺手把下面两条（reserve/keepRecent 等于 SDK 默认）一起带红，
     * 因为那两条的期望值是从 128k 反推的。
     *
     * 判据改成"报告的窗口必须等于**模型自己声明的**窗口"：这才是要验的
     * 东西（拿窗口的路径没错、没读到别的模型），而不是某个具体数字。
     */
    check(
      "窗口与模型声明值一致",
      budgetWindow === declaredWindow,
      `报告 ${budgetWindow} vs 模型 ${declaredWindow}`,
    );

    /*
     * ── 2. 阈值必须与"同样的输入"推出的值一致 ──
     *
     * "等于 16384/20000" 只在 **128k 窗口 + 未设百分比** 时成立。两个变量
     * 都会变：窗口随模型变，百分比是用户设置（本机设了 80%）。
     *
     * 因此期望值必须带上**运行时实际生效的 pct** 去推导，否则会拿
     * "默认比例法"的答案去比"用户 80% 路径"的结果 —— 实测就是这样
     * 报出 `200000 vs 128000`，看着像 bug，其实是期望算错了。
     *
     * pct 从 compaction.reason 里读（"用户设定 80% 触发"），读不到就当未设。
     * 不从 settings 读：那会引入第二个真源，UI 改了没落盘时就假绿。
     */
    const pctInEffect = (() => {
      const m = /用户设定\s*(\d+(?:\.\d+)?)\s*%/.exec(comp.reason ?? "");
      return m ? Number(m[1]) : 0;
    })();
    const expected = planCompactionSettings(declaredWindow, true, { pct: pctInEffect });
    check(
      `reserve 与窗口 ${declaredWindow}${pctInEffect ? ` @${pctInEffect}%` : ""} 的推导值一致`,
      comp.reserveTokens === expected.reserveTokens,
      `实际 ${comp.reserveTokens} vs 期望 ${expected.reserveTokens}`,
    );
    check(
      `keepRecent 与窗口 ${declaredWindow} 的推导值一致`,
      comp.keepRecentTokens === expected.keepRecentTokens,
      `实际 ${comp.keepRecentTokens} vs 期望 ${expected.keepRecentTokens}`,
    );
    check(
      "触发点 = 窗口 - reserve（与 shouldCompact 同判据）",
      comp.triggerTokens === budgetWindow - comp.reserveTokens,
      `${comp.triggerTokens} vs ${budgetWindow - comp.reserveTokens}`,
    );
    check("触发点为正（不会一开会话就压缩）", comp.triggerTokens > 0, `实际 ${comp.triggerTokens}`);

    /* ── 3. 阈值真的进了 SDK 判定路径 ── */
    /**
     * 读 `info.sdk`：那是主进程里**直接调用**
     * `session.settingsManager.getCompactionSettings(session.model)` 得到的，
     * 也就是 SDK 判定压缩时用的同一个方法。
     *
     * 这是"被采纳"的唯一硬证据。只比对我自己算的值没有意义 ——
     * 那只能证明算术对，不能证明注入生效。
     */
    const sdk = info?.sdk;
    check("能从 SDK 读到压缩设置", Boolean(sdk), JSON.stringify(info)?.slice(0, 200));
    if (sdk) {
      check(
        "SDK 实际用的 reserve 就是我算的（注入生效，不是算完丢一边）",
        sdk.reserveTokens === comp.reserveTokens,
        `SDK ${sdk.reserveTokens} vs 报告 ${comp.reserveTokens}`,
      );
      check(
        "SDK 实际用的 keepRecent 就是我算的",
        sdk.keepRecentTokens === comp.keepRecentTokens,
        `SDK ${sdk.keepRecentTokens} vs 报告 ${comp.keepRecentTokens}`,
      );
      check("压缩在 SDK 侧是启用的", sdk.enabled === true, JSON.stringify(sdk));
    }

    /* ── 4. 触发点比例落在合理区间（不会 48% 就压） ── */
    /**
     * 区间上界要含 80%。
     *
     * 原判据是 `ratio > 0.8 && ratio <= 0.9`，而默认路径的等效比例正是
     * **80.0%**（用户设 80% 时更精确）。于是这条断言在完全正常的情况下
     * 也会红——报错文案还自相矛盾：写着"应在 80%~90%"，实际值就是 80.0%。
     * 下界必须是闭区间。
     */
    const ratio = comp.triggerTokens / budgetWindow;
    check(
      `触发比例为 ${(ratio * 100).toFixed(1)}%（应在 80%~90%）`,
      ratio >= 0.8 && ratio <= 0.9,
      `实际 ${(ratio * 100).toFixed(1)}%`,
    );
  }

  /* ── 5. 没有污染用户的全局设置 ── */
  /**
   * 若改用 `SettingsManager.create()`，这些文件会被写入。
   * inMemory 的核心价值就是"不改用户的文件"，必须验。
   */
  const piAfter = fs.existsSync(PI_SETTINGS) ? fs.readFileSync(PI_SETTINGS, "utf-8") : null;
  check("用户 ~/.pi/agent/settings.json 未被改动", piAfter === piBefore, "全局 Pi 设置被写了");

  if (piAfter) {
    let compactionInFile = null;
    try {
      compactionInFile = JSON.parse(piAfter)?.compaction ?? null;
    } catch {
      /* 文件不是 JSON 就跳过这项 */
    }
    if (compactionInFile && typeof compactionInFile === "object") {
      check(
        "全局设置里的 compaction 段没被写入我们的缩放值",
        compactionInFile.reserveTokens !== comp?.reserveTokens || compactionInFile.reserveTokens === 16_384,
        JSON.stringify(compactionInFile),
      );
    }
  }

  /* ── 7. 真触发一次压缩，验证重读预算按余量算 ── */
  /**
   * ## 为什么要真的压一次
   *
   * 前 1~6 步只验了"压缩阈值"。重读预算是另一半需求，而它只在
   * `compaction_end` 时才算 —— 不真的压一次就拿不到数据。
   *
   * 第一版门禁到这里只打印了"本次尚未发生压缩，无数据"，等于这一半
   * **完全没验**。那正是最危险的情形：门禁全绿，但有一半需求没测。
   */
  /**
   * ## 填充量必须按 SDK 口径算，不能凭感觉
   *
   * `prepareCompaction` 的切点由 `keepRecentTokens`（128k 窗口下 20000）
   * 决定：最近 20k token 必须原样保留，可摘要的只有更早的部分。
   * 而 SDK 的 `estimateTokens` 是 **chars / 4**，所以要越过 20k 需要
   * **8 万字符以上**。
   *
   * 我第一次只填了 220 行 × 30 字符 = 6.6k 字符（≈1.6k tok），
   * 结果 `compact()` 直接报 "Nothing to compact (session too small)"，
   * 于是 `estimatedTokensAfter` 不存在、自适应正确退回固定预算 ——
   * 看起来像"自适应没生效"，实际是**样本不够**。
   *
   * 这里填 6 轮 × 3.5 万字符 ≈ 21 万字符 ≈ 5.2 万 token，留足余量。
   * 每轮必须独立成为一条 user 消息（否则会被合并，切点落不下去）。
   */
  /**
   * ⚠️ 填充量必须随 keepRecentTokens 缩放（2026-11-12 修正）。
   *
   * 上面那段"6 轮 × 3.5 万字符"是按 **keepRecent=20000**（128k 窗口）
   * 算的。换成 1M 窗口后 keepRecent 抬到上限 100000，同样的 21 万字符
   * （≈5.2 万 tok）**根本越不过保留区**，`compact()` 就一直报
   * "Nothing to compact (session too small)"，于是重读预算永远拿不到 ——
   * 表现为"自适应没生效"，实际是样本量不够。
   *
   * 这正是上面注释里那条教训的复发：填充量要按 SDK 口径算，而 SDK 口径
   * 已经随窗口变了。所以这里用 `comp.keepRecentTokens` 反推所需字符数，
   * 再留 1.6 倍余量（estimateTokens = ceil(chars/4)，中文占位每字符 1 tok
   * 的估算偏保守，留余量比卡边安全）。
   */
  const needChars = Math.max(80_000, Math.ceil((comp?.keepRecentTokens ?? 20_000) * 4 * 1.6));
  const perRound = Math.ceil(needChars / 6);
  const filler = (tag) => {
    const line = `[${tag}] 背景资料占位文本，用于把上下文推过可压缩阈值；`;
    const n = Math.ceil(perRound / line.length);
    return Array.from({ length: n }, (_, i) => `${line}样本行 ${i}。`).join("\n");
  };
  console.log(
    `   ⓘ 填充：keepRecent=${comp?.keepRecentTokens} → 需 ${needChars} 字符（6 轮 × ${perRound}）`,
  );

  await win.evaluate(
    (x) => window.cerebro.prompt(x),
    `请用 read 工具读取这两个文件的全文（不要总结）：\n1) ${SMALL}\n2) ${BIG}`,
  );
  await win.waitForTimeout(14_000);

  for (const tag of ["A", "B", "C", "D", "E", "F"]) {
    await win.evaluate((x) => window.cerebro.prompt(x), filler(tag));
    await win.waitForTimeout(3_000);
  }
  /* 给最后一轮留出完成时间 */
  await win.waitForTimeout(8_000);

  /* 手动压缩（走真实 SDK compact()，摘要由 mock 提供） */
  const cr = await win.evaluate(() => window.cerebro.compact());
  console.log(`   ⓘ 压缩返回：${JSON.stringify(cr).slice(0, 160)}`);
  await win.waitForTimeout(6_000);

  const after = await win.evaluate(() => window.cerebro.contextBudget());
  const rc = after?.recall;

  check("压缩后拿到了重读预算（说明 compaction_end 真的走到了）", Boolean(rc), JSON.stringify(after)?.slice(0, 240));
  if (rc) {
    check("预算走的是自适应（不是退回固定值）", rc.adaptive === true, JSON.stringify(rc));
    check(
      "带出了压缩后余量（可归因）",
      typeof rc.spareTokens === "number" && rc.spareTokens >= 0,
      JSON.stringify(rc),
    );
    check(
      "预算是按余量算出来的，不等于固定 8000（证明自适应确实生效）",
      rc.budgetTokens !== 8_000 || rc.spareTokens === null,
      `预算 ${rc.budgetTokens}，余量 ${rc.spareTokens}`,
    );
    console.log(`   ⓘ 重读预算：${rc.budgetTokens} tok（余量 ${rc.spareTokens}，最多 ${rc.maxFiles} 个文件，单文件 ≤ ${rc.perFileTokens}）`);
    console.log(`   ⓘ 依据：${rc.reason}`);
  }

  /* 重读结果应与预算一致（不能预算算小了却仍读进超量内容） */
  const rec = await win.evaluate(() => window.cerebro.compactRecall());
  if (rec && rec.injected) {
    check(
      "实际重读占用不超过预算",
      rec.estimatedTokens <= (rc?.budgetTokens ?? Number.POSITIVE_INFINITY),
      `重读 ${rec.estimatedTokens} vs 预算 ${rc?.budgetTokens}`,
    );
    console.log(`   ⓘ 实际重读 ${rec.picked.length} 个文件、约 ${rec.estimatedTokens} tok`);
  } else {
    console.log(`   ⓘ 重读未注入（${rec?.error ?? "无记录"}）—— 不影响预算断言`);
  }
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
  try {
    await gw.close?.();
  } catch {}
}

console.log(`\n${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
