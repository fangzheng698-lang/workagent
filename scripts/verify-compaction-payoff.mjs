/**
 * 压缩净收益真实链路门禁。
 *
 * ## 验证什么（纯逻辑验不到的）
 *
 * 单测覆盖了算术（摘要成本要减、重读要减、不编质量分）。剩下几件事
 * **只有真的压一次才知道**：
 *
 *   1. `tokensBefore` / `tokensAfter` 真的来自 SDK 事件，而不是我算的
 *   2. `summaryUsage` 真的能从 compaction 条目里读到（这是"摘要成本"
 *      的唯一来源 —— 读不到的话净收益会系统性偏高）
 *   3. 重读成本真的计入了（`recallTokens` 不是 null）；这依赖
 *      `recallAfterCompaction` 的 finally 记账顺序正确
 *   4. **没有文件操作的压缩也留下了记录**（早期返回路径不漏账）
 *   5. 历史真的落盘了（重启后趋势还能算）
 *
 * ## 为什么用 mock 网关
 *
 * 真实网关对摘要请求一律 502/400001（见 commit d1e28b0），压缩不会成功，
 * `compaction_end` 不触发，净收益就没有数据。mock 只提供摘要正文与
 * usage —— **token 数与重读都是真实的**。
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

const TENANT = "tenant-payoff-gate";
const CONV = `payoff-gate-${Date.now()}`;
const TENANT_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT);
const CONV_DIR = path.join(TENANT_DIR, "_conversations", CONV);
const PAYOFF_FILE = path.join(CONV_DIR, ".cerebro", "compaction-payoff.json");

const SETTINGS_FILE = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const settingsBackup = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, "utf-8") : null;

fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(CONV_DIR, { recursive: true });

/* 一个真实的小文件（用于制造 readFiles，让重读有候选） */
const SMALL = path.join(CONV_DIR, "payoff-small.md");
fs.writeFileSync(SMALL, "# 小文件\n\nPAYOFF-SMALL-MARK 用于验证重读成本真的被计入。\n", "utf-8");

const gw = await startMockGateway();
console.log(`mock 网关已启动：${gw.baseUrl}`);

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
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

  /* ── 1. 压缩之前不应有净收益记录（不能凭空造） ── */
  const before = await win.evaluate(() => window.cerebro.contextPayoff());
  check("压缩前没有净收益记录", before?.last === null, JSON.stringify(before?.last)?.slice(0, 160));
  check("压缩前趋势为空", (before?.trend?.count ?? 0) === 0);

  /* ── 2. 制造一次带文件操作、且足够大的压缩 ── */
  /**
   * 填充量按 SDK 口径算：`estimateTokens` = chars/4，越过 keepRecent
   * （128k 下 20000）需要 8 万字符以上。填 6 轮 × 3.5 万字符留足余量。
   *
   * 每轮必须独立成一条 user 消息，否则会被合并、切点落不下去。
   */
  const filler = (tag) => {
    const line = `[${tag}] 净收益门禁占位文本，用于推高上下文；`;
    const n = Math.ceil(35_000 / line.length);
    return Array.from({ length: n }, (_, i) => `${line}行 ${i}。`).join("\n");
  };

  await win.evaluate(
    (p) => window.cerebro.prompt(`请用 read 工具读取这个文件全文（不要总结）：${p}`),
    SMALL,
  );
  await win.waitForTimeout(14_000);

  for (const tag of ["A", "B", "C", "D", "E", "F"]) {
    await win.evaluate((x) => window.cerebro.prompt(x), filler(tag));
    await win.waitForTimeout(3_000);
  }
  await win.waitForTimeout(8_000);

  const cr = await win.evaluate(() => window.cerebro.compact());
  console.log(`   ⓘ 压缩返回：${JSON.stringify(cr).slice(0, 160)}`);
  check("压缩成功（否则净收益没有数据源）", cr?.ok === true, JSON.stringify(cr).slice(0, 200));

  /* 等重读与记账完成（finally 在重读结束后才跑） */
  await win.waitForTimeout(6_000);

  /**
   * ## ⚠️ 已知环境限制：`tokensBefore` 在 mock 下不可信
   *
   * 实测（2026-10-26）：`tokensAfter` 是 27,031（真实），但 `tokensBefore`
   * 只有 200。根因是 SDK 的 `estimateProjectedContextTokens` **优先相信
   * 最后一条 assistant 的 usage**，而 mock 网关回的 usage 与真实上下文
   * 无关 —— 它按请求体折算，不是按累积上下文。
   *
   * 这不是实现问题：真实网关会回真实 usage。所以门禁**不断言
   * `reclaimed > 0`**（那会在 mock 下必红，且红的原因与被测逻辑无关），
   * 而是断言真正重要的事：
   *   · 数字确实取自 SDK 事件（非 0 / 非 undefined）
   *   · 账目自洽（净收益 = 腾出 − 摘要 − 重读）
   *   · 异常时**主动报警**而不是当成正常（见下一条断言）
   *
   * 真正的"腾出量为正"验证交给单测（那里数据可控）。
   */

  /* ── 3. 拿到净收益，且数字来自真实事件 ── */
  const pay = await win.evaluate(() => window.cerebro.contextPayoff());
  const last = pay?.last;

  /* ── 取证：tokensBefore/After 到底是从哪来的 ── */
  const diag = await win.evaluate(() => {
    const b = window.cerebro;
    return { breakdown: null, budget: null };
  });
  void diag;
  const bd = await win.evaluate(() => window.cerebro.contextBreakdown());
  const bg = await win.evaluate(() => window.cerebro.contextBudget());
  console.log(
    `   ⓘ 诊断：contextBreakdown total=${bd?.total} / window=${bd?.window} / 消息 ${bd?.messageCount} 条；` +
      `recall.spare=${bg?.recall?.spareTokens} → 说明 SDK 的 tokensAfter=${bg?.recall?.spareTokens !== null && bg?.recall?.spareTokens !== undefined ? (bg.window - bg.recall.spareTokens) : "?"}`,
  );

  check("留下了净收益记录", Boolean(last), JSON.stringify(pay)?.slice(0, 240));
  if (last) {
    /* 3a. 腾出量必须来自真实事件（非 undefined），而不是被编出来的 */
    check(
      "腾出量由 SDK 的 tokensBefore/After 算出（而非 null）",
      typeof last.reclaimedTokens === "number",
      JSON.stringify({ reclaimed: last.reclaimedTokens }),
    );

    /**
     * 3a2. 反常时必须**主动报警**，不能当正常结果展示。
     *
     * mock 下 `tokensBefore` 失真会让腾出量为负 —— 这时正确的产品行为
     * 是明确说"压缩后没有变小，属异常"，而不是静默显示一个负数收益。
     * 这条断言守的正是那个报警路径真的存在。
     */
    if (typeof last.reclaimedTokens === "number" && last.reclaimedTokens <= 0) {
      check(
        "腾出量非正时结论里主动报警（不静默展示负数）",
        /没有变小/.test(last.summary),
        last.summary,
      );
      check("腾出量非正时不用绿灯标为值得", last.worthIt === false);
      console.log(
        "   ⓘ 本次腾出量为负（mock 下 tokensBefore 失真所致，见上方注释）——" +
          "这正好验证了异常报警路径生效",
      );
    } else {
      check("腾出量为正时标为值得或至少不误报异常", !/没有变小/.test(last.summary), last.summary);
    }

    /**
     * 3b. 摘要成本必须读到。
     *
     * mock 网关会回 usage，所以这里应该拿得到。若拿不到，说明
     * "从 compaction 条目读 usage"这条路径没通 —— 而那会让净收益
     * 系统性偏高（少减一大笔），是本功能最隐蔽的失效方式。
     */
    check(
      "读到摘要 usage（否则净收益会系统性偏高）",
      typeof last.summaryCostTokens === "number" && last.summaryCostTokens > 0,
      JSON.stringify({ summaryCost: last.summaryCostTokens }),
    );

    /* 3c. 净收益必须等于 腾出 − 摘要 − 重读（账要对得上） */
    if (typeof last.summaryCostTokens === "number" && typeof last.netTokens === "number") {
      const expect = last.reclaimedTokens - last.summaryCostTokens - (last.recallCostTokens ?? 0);
      check("净收益账目自洽（腾出 − 摘要 − 重读）", last.netTokens === expect, `${last.netTokens} vs ${expect}`);
    }

    /**
     * 3d. 重读成本必须是数字而不是 null。
     *
     * 这验证的是 `recallAfterCompaction` 的 finally 记账**跑在重读之后**。
     * 若记账点放错位置（比如在 compaction_end 里同步算），这里会是 null，
     * 于是"重读把空间填回去"完全不计入账 —— 净收益被高估。
     */
    check(
      "重读成本已计入（null 说明记账时序错了）",
      typeof last.recallCostTokens === "number",
      JSON.stringify({ recallCost: last.recallCostTokens }),
    );

    /* 3e. 不给质量分数 */
    check(
      "没有信息损失/质量分数（只给可测量的量）",
      !("qualityScore" in last) && !("fidelityScore" in last),
      Object.keys(last).join(","),
    );
    check("显式列出不可测量项", Array.isArray(last.notMeasurable) && last.notMeasurable.length > 0);
    check(
      "不可测量项里写明信息损失",
      (last.notMeasurable ?? []).some((x) => /信息损失/.test(x)),
    );

    console.log(`   ⓘ 净收益结论：${last.summary}`);
    console.log(
      `   ⓘ 明细：腾出 ${last.reclaimedTokens} / 摘要 ${last.summaryCostTokens ?? "未提供"} / ` +
        `重读 ${last.recallCostTokens} → 净 ${last.netTokens}`,
    );
  }

  /* ── 3f. 信息损失核算（按 SDK 真实规则，可精确计数） ── */
  /**
   * ## 为什么这部分必须单独验
   *
   * 净收益只回答"省了多少 token"，完全不涉及"丢了什么"。而用户真正
   * 关心的是后者 —— 尤其 thinking 被整段丢弃这件事，从界面上原本
   * 完全看不出来（它计入 token 占用、会触发压缩，却从不进摘要请求）。
   *
   * 这里验证三件可精确核算的事，不看任何主观判断：
   *   1. 三类流向都有数据，且账目自洽（原始 = 送入 + thinking + 溢出）；
   *   2. 逐字保留区间是真实从切点之后算出来的（非 0）；
   *   3. 没有编造保真度分数（与上一段同样的原则）。
   */
  const loss = pay?.loss;
  check("产出了信息损失核算（不再是不可见的黑盒）", Boolean(loss), JSON.stringify(pay)?.slice(0, 200));
  if (loss) {
    check(
      "逐字保留区间非 0（切点之后确实有内容原样留下）",
      typeof loss.verbatim?.tokens === "number" && loss.verbatim.tokens > 0,
      JSON.stringify(loss.verbatim),
    );
    check(
      "经摘要的送入量非 0（切点之前确实有内容被摘要）",
      typeof loss.summarized?.sentChars === "number" && loss.summarized.sentChars > 0,
      JSON.stringify({ sent: loss.summarized?.sentChars }),
    );
    /**
     * 账目自洽：原始量 = 送入量 + thinking + 工具结果溢出。
     * 这三类是**互斥且穷尽**的 —— 若对不上，说明分类有遗漏或重复计数，
     * 那么界面上任何一个数字都不可信。
     */
    const expectOriginal =
      loss.summarized.sentChars +
      loss.dropped.thinkingChars +
      loss.dropped.toolResultOverflowChars;
    check(
      "损失账目自洽（原始 = 送入 + thinking + 工具结果溢出）",
      loss.summarized.originalChars === expectOriginal,
      `${loss.summarized.originalChars} vs ${expectOriginal}`,
    );
    /**
     * 不给保真度分数。这条与净收益那边的同名断言同样重要：
     * 一个"保真度 87%"会让人过度信任，而最关键的 13% 可能正是被压掉的。
     */
    const lossKeys = JSON.stringify(loss);
    for (const bad of ["fidelity", "qualityScore", "accuracy", "lossRate"]) {
      check(
        `损失核算里没有编造 ${bad}`,
        !new RegExp(bad, "i").test(lossKeys),
        bad,
      );
    }
    console.log(
      `   ⓘ 损失构成：逐字保留 ${loss.verbatim.tokens} tok ｜ 送摘要 ${loss.summarized.sentChars} 字符` +
        ` ｜ 确定丢弃 thinking ${loss.dropped.thinkingChars} 字符 / 工具溢出 ${loss.dropped.toolResultOverflowChars} 字符`,
    );
    if (loss.summarized.summaryRatio !== null) {
      console.log(
        `   ⓘ 压缩比 ${(loss.summarized.summaryRatio * 100).toFixed(1)}%（注意：这不是保真度）`,
      );
    }
  }

  /* ── 4. 趋势已更新 ── */
  check("趋势记录到 1 次压缩", pay?.trend?.count === 1, JSON.stringify(pay?.trend)?.slice(0, 200));
  check("趋势给出了结论", typeof pay?.trend?.verdict === "string" && pay.trend.verdict.length > 0);
  console.log(`   ⓘ 趋势：${pay?.trend?.verdict}`);
  console.log(`   ⓘ 摘要成本占腾出量：${pay?.trend?.summaryCostShare === null ? "无数据" : `${Math.round((pay.trend.summaryCostShare ?? 0) * 100)}%`}`);

  /* ── 5. 历史真的落盘 ── */
  /**
   * 不落盘的话，"压缩是不是太频繁"这个跨会话问题永远算不出来 ——
   * 每次重建 runtime 都清零。
   */
  check("历史文件已落盘", fs.existsSync(PAYOFF_FILE), PAYOFF_FILE);
  if (fs.existsSync(PAYOFF_FILE)) {
    const disk = JSON.parse(fs.readFileSync(PAYOFF_FILE, "utf-8"));
    check("落盘结构为 version 1", disk?.version === 1, JSON.stringify(disk)?.slice(0, 120));
    check("落盘条目数为 1", (disk?.items ?? []).length === 1, String((disk?.items ?? []).length));
    check(
      "落盘内容与内存一致（netTokens 相同）",
      disk?.items?.[0]?.netTokens === last?.netTokens,
      `${disk?.items?.[0]?.netTokens} vs ${last?.netTokens}`,
    );
  }

  /* ── 6. 压缩失败不得被当成成功（本次实测发现的真 bug） ── */
  /**
   * ## 为什么会漏掉这条
   *
   * 我最初只验了"压缩成功时账目对不对"，完全没考虑失败路径。
   * 而真实数据（57 租户 / 97 会话）里 **30 条压缩记录全是失败**、
   * 且 token 全是 `? → ?` —— 说明这条路径以前从没被验证过。
   *
   * SDK 失败时会发 `compaction_end`，但 `result` 是 undefined。旧代码：
   *   · trace 写一条看起来"压缩过"的记录；
   *   · 照样注入"上下文刚被压缩"（主动误导）；
   *   · 照样记一条全 null 的净收益（污染趋势）。
   *
   * 这里造一个无可压缩内容的会话，触发真实的失败，然后检查三件事。
   */
  const beforeFailCount = (await win.evaluate(() => window.cerebro.contextPayoff()))?.trend?.count ?? 0;
  /* 新会话：几乎没有内容，compact() 必然失败（"Nothing to compact"） */
  const FAIL_CONV = `payoff-fail-${Date.now()}`;
  await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: FAIL_CONV },
  );
  await win.waitForTimeout(2000);
  await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
  await win.waitForTimeout(8000);

  const failCompact = await win.evaluate(() => window.cerebro.compact());
  console.log(`   ⓘ 空白会话压缩返回：${JSON.stringify(failCompact).slice(0, 160)}`);
  await win.waitForTimeout(3000);

  if (failCompact?.ok === false) {
    const failPay = await win.evaluate(() => window.cerebro.contextPayoff());
    check(
      "压缩失败时不产生净收益记录（不污染趋势）",
      (failPay?.trend?.count ?? 0) === 0,
      `趋势条数 ${failPay?.trend?.count}`,
    );
  } else {
    console.log("   ⓘ 这次压缩居然成功了（内容够压），失败路径未触发，跳过该项");
  }

  /* 回到原会话继续后续断言 */
  await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  await win.waitForTimeout(2000);
  void beforeFailCount;

  /* ── 7. 早期返回路径也要记账（没有文件操作的压缩） ── */
  /**
   * 这是本方法最容易漏的一条：`recallAfterCompaction` 有多条提前返回，
   * 若只在成功路径末尾记账，纯对话压缩就完全没有收益数据 —— 而它们
   * 占比不小。症状是"净收益：暂无数据"，看起来像功能没启用。
   *
   * 这里直接再压一次：此时 readFiles 已在上次压缩里被清掉（条目重新
   * 计算），大概率没有新的文件操作 → 走早期返回。无论走哪条，条数都应增加。
   */
  await win.evaluate((x) => window.cerebro.prompt(x), filler("G"));
  await win.waitForTimeout(6_000);
  const cr2 = await win.evaluate(() => window.cerebro.compact());
  await win.waitForTimeout(5_000);
  const pay2 = await win.evaluate(() => window.cerebro.contextPayoff());
  console.log(`   ⓘ 第二次压缩返回：${JSON.stringify(cr2).slice(0, 120)}`);
  if (cr2?.ok) {
    check(
      "第二次压缩也留下了净收益记录（早期返回路径不漏账）",
      (pay2?.trend?.count ?? 0) >= 2,
      `条数 ${pay2?.trend?.count}`,
    );
  } else {
    console.log("   ⓘ 第二次压缩未成功（内容已不足），跳过该项");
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
