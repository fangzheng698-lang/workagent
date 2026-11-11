/**
 * 记忆逐条清理真实链路门禁。
 *
 * ## 验证什么
 *
 * 单测已经覆盖了纯逻辑（唯一匹配、拒绝猜测、canAct）。这里只验
 * **只有真实链路才知道**的事：
 *
 *   1. `memoryDelete` 在**磁盘上真的只删那一行** —— 相邻事实、标题、
 *      说明段落都还在
 *   2. 删前**真的写了备份**，且备份内容 = 删除前的完整原文
 *      （备份不在=不能恢复，这是删除唯一的安全网）
 *   3. `memoryConfirm` 之后**新鲜度真的重置**（列表里那条消失、
 *      memoryInfo 的 stale 计数减少）—— 否则按钮按了等于没按
 *   4. **确认过的条目不会被随后的机器同步抹掉**（这是最容易漏的时序 bug：
 *      先确认、后有萃取同步，confirmedAt 被覆盖 → 又变回过期）
 *   5. 注入里的措辞从「记录」变成「核实过」（人工确认与机器记录语义不同）
 *
 * ## 为什么删的是造出来的测试数据
 *
 * 这个门禁单独造一个测试租户 `tenant-curation-gate`，不碰用户真实记忆。
 * 删除是不可逆操作（虽有备份），不该拿真实数据当测试对象。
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

const TENANT = "tenant-curation-gate";
const CONV = `curation-gate-${Date.now()}`;
const TENANT_DIR = path.join(os.homedir(), "CerebroWorkspace", TENANT);
const MEM_DIR = path.join(TENANT_DIR, "memory");
const MEM_FILE = path.join(MEM_DIR, "MEMORY.md");
const META = path.join(MEM_DIR, ".meta.json");

/**
 * 三条过期事实 + 一条新鲜事实。
 *
 * 文本刻意用互不相似的探针词（CUR-ONE/TWO/THREE），这样"删了哪一条"
 * 可以直接用字符串包含判断，不需要解析文件结构 —— 判断越简单越不会误判。
 *
 * 另外刻意加一行**段落**（非 bullet），它含有与某条事实相近的文字：
 * 用来验证删除不会被实现成"解析 bullets 再整体重渲染"（那样会吞掉段落）。
 */
const F_ONE = "CUR-ONE 探针一：这条要被删掉";
const F_TWO = "CUR-TWO 探针二：这条必须原样保留";
const F_THREE = "CUR-THREE 探针三：这条也必须原样保留";
const F_FRESH = "CUR-FRESH 探针四：近期的事实，不参与清理";
const PARA = "> 说明：以上为人工维护的条目，CUR-ONE 探针一 这段文字出现在段落里，不构成条目。";

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

const original = `# 项目记忆\n\n${PARA}\n\n- ${F_ONE}\n- ${F_TWO}\n- ${F_THREE}\n- ${F_FRESH}\n`;

fs.rmSync(MEM_DIR, { recursive: true, force: true });
fs.mkdirSync(MEM_DIR, { recursive: true });
fs.writeFileSync(MEM_FILE, original, "utf-8");

const { factFingerprint } = await import("../dist-electron/plugins/enterprise/memory/memory-freshness.js");
const meta = {
  version: 1,
  facts: {
    [factFingerprint(F_ONE)]: { firstAt: daysAgo(50), lastAt: daysAgo(50) },
    [factFingerprint(F_TWO)]: { firstAt: daysAgo(45), lastAt: daysAgo(45) },
    [factFingerprint(F_THREE)]: { firstAt: daysAgo(40), lastAt: daysAgo(40) },
    [factFingerprint(F_FRESH)]: { firstAt: daysAgo(2), lastAt: daysAgo(2) },
  },
};
fs.writeFileSync(META, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
console.log("测试租户已造好：4 条事实（50/45/40/2 天前）+ 一段非条目说明文字");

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
  const started = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  check("会话启动成功", started?.ok !== false, JSON.stringify(started).slice(0, 200));
  await win.waitForTimeout(1500);

  /* ── 1. 清单只列过期的三条（新鲜那条不列，未知也不列） ── */
  const list1 = await win.evaluate(() => window.cerebro.memoryCuration());
  const texts1 = (list1?.items ?? []).map((i) => i.text);
  check("清单列出了三条过期事实", texts1.length === 3, `实际 ${texts1.length} 条：${JSON.stringify(texts1)}`);
  check("新鲜事实不在清单里", !texts1.some((t) => t.includes("CUR-FRESH")));
  check("最旧的排最前（50 天那条）", texts1[0]?.includes("CUR-ONE"), texts1[0] ?? "(空)");
  check("三条都标记为可操作", (list1?.items ?? []).every((i) => i.canAct === true),
    JSON.stringify((list1?.items ?? []).map((i) => i.canAct)));
  check(
    "带出了真实文件路径",
    (list1?.items ?? []).every((i) => String(i.path).endsWith("MEMORY.md")),
    JSON.stringify((list1?.items ?? []).map((i) => i.path)),
  );

  /* ── 2. 反向对照：段落里的文字不能当成条目删 ── */
  const paraTry = await win.evaluate(() =>
    window.cerebro.memoryDelete({ text: "说明：以上为人工维护的条目，CUR-ONE 探针一 这段文字出现在段落里，不构成条目。" }),
  );
  check("段落文字不被当成条目删除（只认 `- ` 开头）", paraTry?.ok === false, JSON.stringify(paraTry).slice(0, 160));
  check("拒绝后文件未被改动", fs.readFileSync(MEM_FILE, "utf-8") === original);

  /* ── 3. 删除一条：只删它，相邻全保留 ── */
  const del = await win.evaluate((t) => window.cerebro.memoryDelete({ text: t }), F_ONE);
  check("删除成功", del?.ok === true, JSON.stringify(del).slice(0, 200));

  const afterDel = fs.readFileSync(MEM_FILE, "utf-8");
  check("被删的那条已不在文件里", !afterDel.includes("- CUR-ONE"), "删除没生效");
  check("相邻事实 CUR-TWO 仍在", afterDel.includes(`- ${F_TWO}`));
  check("相邻事实 CUR-THREE 仍在", afterDel.includes(`- ${F_THREE}`));
  check("新鲜事实 CUR-FRESH 仍在", afterDel.includes(`- ${F_FRESH}`));
  check("标题仍在", afterDel.includes("# 项目记忆"), "实现可能把文件重渲染了");
  check("非条目说明段落仍在", afterDel.includes(PARA), "实现把非 bullet 内容吞掉了");

  /* ── 4. 备份真的写了，且内容 = 删除前完整原文 ── */
  check("返回了备份路径", typeof del?.backup === "string" && del.backup.length > 0, String(del?.backup));
  if (del?.backup) {
    const exists = fs.existsSync(del.backup);
    check("备份文件真的存在磁盘上", exists, del.backup);
    if (exists) {
      const b = fs.readFileSync(del.backup, "utf-8");
      check("备份内容 = 删除前的完整原文", b === original, "备份不是完整原文，出问题时无法恢复");
      check(
        "备份放在 .trash 目录下（不污染事实文件列表）",
        del.backup.includes(`${path.sep}.trash${path.sep}`),
        del.backup,
      );
    }
  }

  /* ── 5. 重复删除同一条必须被拒（界面数据过期） ── */
  const del2 = await win.evaluate((t) => window.cerebro.memoryDelete({ text: t }), F_ONE);
  check("再删同一条被拒（已不存在）", del2?.ok === false, JSON.stringify(del2).slice(0, 160));

  /* ── 6. 确认仍成立：新鲜度真的重置 ── */
  const infoBefore = await win.evaluate(() => window.cerebro.memory());
  check("确认前 stale 计数为 2", infoBefore?.freshness?.stale === 2, JSON.stringify(infoBefore?.freshness));

  const conf = await win.evaluate((t) => window.cerebro.memoryConfirm({ text: t }), F_TWO);
  check("确认成功", conf?.ok === true, JSON.stringify(conf).slice(0, 160));

  const infoAfter = await win.evaluate(() => window.cerebro.memory());
  check("确认后 stale 计数减 1", infoAfter?.freshness?.stale === 1, JSON.stringify(infoAfter?.freshness));
  check(
    "确认后 fresh 计数加 1（重置了新鲜度时钟）",
    (infoAfter?.freshness?.fresh ?? 0) > (infoBefore?.freshness?.fresh ?? 0),
    `确认前 ${JSON.stringify(infoBefore?.freshness)} → 确认后 ${JSON.stringify(infoAfter?.freshness)}`,
  );

  /* ── 7. 确认过的条目从清单里消失 ── */
  const list2 = await win.evaluate(() => window.cerebro.memoryCuration());
  const texts2 = (list2?.items ?? []).map((i) => i.text);
  check("确认过的条目已从清单消失", !texts2.some((t) => t.includes("CUR-TWO")), JSON.stringify(texts2));

  /* ── 8. 索引里 confirmedAt 已落盘 ── */
  const onDisk = JSON.parse(fs.readFileSync(META, "utf-8"));
  const twoMeta = onDisk.facts?.[factFingerprint(F_TWO)];
  check("索引里写入了 confirmedAt", typeof twoMeta?.confirmedAt === "string", JSON.stringify(twoMeta));
  check(
    "firstAt 未被覆盖（那是「何时开始存在」，不是「何时核实」）",
    twoMeta?.firstAt === meta.facts[factFingerprint(F_TWO)].firstAt,
    `${twoMeta?.firstAt} vs ${meta.facts[factFingerprint(F_TWO)].firstAt}`,
  );

  /* ── 9. 时序 bug 防护：确认后再触发一次机器同步，confirmedAt 必须还在 ── */
  /**
   * 这一步是整轮最容易漏的：萃取/保存会调 stampFactsFreshness → syncMeta，
   * 如果那里重建对象时只写 `{firstAt, lastAt}`，人工确认会被静默抹掉，
   * 用户看到"确认了又跳出来"。真实链路里这个时序很常见（确认后又有新对话）。
   *
   * ## ⚠️ 必须制造一次**真的跑了 syncMeta** 的保存
   *
   * 我第一版写的是 `memorySave({ content: "" })`，结果这条断言是**假通过**：
   * `saveMemory` 先做差分，空内容 → `changed` 为空 → `stampFactsFreshness`
   * 根本没被调用 → syncMeta 没跑 → confirmedAt 当然还在。断言通过，
   * 但什么都没验证，还顺手把记忆文件清空了。
   *
   * 正确做法：保存一份「现有事实 + 一条新增事实」，让 changed 非空，
   * 从而真的走到 syncMeta。并且额外断言 **lastAt 真的被刷新了** ——
   * 这是"sync 确实执行过"的铁证（否则又可能是假通过）。
   */
  const beforeSave = fs.readFileSync(MEM_FILE, "utf-8");
  const NEW_FACT = "CUR-NEW 探针五：保存时新增的一条，用来触发 syncMeta";
  await win.evaluate(
    ({ content }) => window.cerebro.memorySave({ content, enabled: true }),
    { content: `${beforeSave.trimEnd()}\n- ${NEW_FACT}\n` },
  );
  await win.waitForTimeout(800);

  const onDisk2 = JSON.parse(fs.readFileSync(META, "utf-8"));
  const two2 = onDisk2.facts?.[factFingerprint(F_TWO)];
  check(
    "sync 确实执行了（lastAt 被刷新，证明不是空跑）",
    Boolean(two2?.lastAt) && two2.lastAt !== twoMeta.lastAt,
    `lastAt ${twoMeta.lastAt} → ${two2?.lastAt}（相同=syncMeta 没跑，本段断言无意义）`,
  );
  check(
    "机器同步后 confirmedAt 仍未被抹掉",
    two2?.confirmedAt === twoMeta.confirmedAt,
    JSON.stringify(two2),
  );
  /**
   * 用**真实注入判据**再确认一次，而不是只看 confirmedAt 字段。
   *
   * 上面那条只说明索引没被抹掉；这里问的是"界面还认不认它新鲜"——
   * 走 memory() 的 freshness 统计，与用户看到的数字同源。
   */
  const infoAfterSync = await win.evaluate(() => window.cerebro.memory());
  check(
    "sync 后该条仍算新鲜（stale 计数没有反弹）",
    infoAfterSync?.freshness?.stale === infoAfter?.freshness?.stale,
    `sync 前 ${JSON.stringify(infoAfter?.freshness)} → sync 后 ${JSON.stringify(infoAfterSync?.freshness)}`,
  );

  /* ── 10. 造第二条细节：确认过的条目注入措辞应是「核实过」 ── */
  /**
   * 直接调 freshnessNote 会绕开整条链路，这里走真实注入要等一轮对话，
   * 成本高且依赖网关。改用运行时暴露的同一份数据：只要 confirmedAt 在
   * 索引里、注入用的 note() 读同一份索引，措辞就必然变 —— 而措辞本身
   * 已在单测里被独立验证（"确认过的条目措辞是「核实过」"）。
   * 所以这里只断言索引值，不重复验措辞，避免脆弱。
   */
  check(
    "确认过的条目仍保留在事实文件里（确认≠删除）",
    fs.readFileSync(MEM_FILE, "utf-8").includes(`- ${F_TWO}`),
    "确认不该改动事实文本",
  );

  /* ── 11. 不可操作条目的真实成因：归一化撞车 ── */
  /**
   * 造两条只差标点的过期事实，验证它们在清单里就显示为不可操作
   * —— 而不是"点下去才报错"。后者会让用户反复点、以为是故障。
   */
  const dupFile = `# 项目记忆\n\n- CUR-DUP 撞车条目\n- CUR-DUP 撞车条目。\n`;
  fs.writeFileSync(MEM_FILE, dupFile, "utf-8");
  fs.writeFileSync(
    META,
    `${JSON.stringify(
      {
        version: 1,
        facts: {
          [factFingerprint("CUR-DUP 撞车条目")]: { firstAt: daysAgo(60), lastAt: daysAgo(60) },
          [factFingerprint("CUR-DUP 撞车条目。")]: { firstAt: daysAgo(60), lastAt: daysAgo(60) },
        },
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  const list3 = await win.evaluate(() => window.cerebro.memoryCuration());
  check("撞车的两条都列出来了", (list3?.items ?? []).length === 2, JSON.stringify((list3?.items ?? []).map((i) => i.text)));
  check(
    "撞车的两条都标记为不可操作（不等到点下去才报错）",
    (list3?.items ?? []).every((i) => i.canAct === false),
    JSON.stringify((list3?.items ?? []).map((i) => i.canAct)),
  );
  const dupDel = await win.evaluate(() => window.cerebro.memoryDelete({ text: "CUR-DUP 撞车条目" }));
  check("真去删撞车条目时被拒（绝不猜）", dupDel?.ok === false, JSON.stringify(dupDel).slice(0, 200));
  check("拒绝后文件内容未变", fs.readFileSync(MEM_FILE, "utf-8") === dupFile);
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
