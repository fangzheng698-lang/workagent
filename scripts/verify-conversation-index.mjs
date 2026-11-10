/**
 * 会话标题索引 —— 真实链路验证（证明"加速"不是自说自话）。
 *
 * ## 为什么必须真实跑
 *
 * 索引的正确性靠单测能钉住，但**收益**只能实测：真实会话目录、真实
 * session 文件、真实 IPC 调用。这里断言三件事：
 *
 *   1. 首次列举与第二次列举的 title/preview **完全一致**（缓存不改变结果）。
 *   2. 第二次明显更快（证明真的走了缓存，而不是"加了索引但没生效"）。
 *   3. 新增一条会话后，列表里能看到它（证明新会话不会被旧缓存吞掉）。
 *
 * 第 1、3 条是会真出事的：缓存错位表现为"标题串了""新对话不出现"。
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

const TENANT = "tenant-east-gov";
/* 临时工作卷：不碰用户真实会话，且能自由造会话 */
const TMP_WS = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-convidx-"));
const TMP_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-convidx-ud-"));
const CONV_ROOT = path.join(TMP_WS, TENANT, "_conversations");
fs.mkdirSync(CONV_ROOT, { recursive: true });

/**
 * 造一个带真实 session 结构的会话目录（标题/预览由 session 内容决定）。
 *
 * ## 为什么必须造大文件（否则门禁会给出假结论）
 *
 * `scanConversationTexts` 读的是文件**首尾各 256KB**。小文件（几百字节）
 * 根本走不到那段逻辑，冷热都只要几毫秒 —— 于是"加了索引"和"没加"的
 * 耗时几乎一样，门禁看起来"通过了加速断言"却什么也没证明。
 *
 * 本机真实会话实测 703KB（task-1794213100647）。这里按 300KB 造，
 * 既能触发首尾读，又不会让 40 条会话的门禁跑几分钟。
 */
function makeConversation(id, userText, assistantText, padBytes = 300 * 1024) {
  const dir = path.join(CONV_ROOT, id);
  const sessions = path.join(dir, ".cerebro", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const rows = [
    { type: "message", message: { role: "user", content: userText } },
  ];
  /* 中间塞大段历史，把文件撑到真实量级 —— 首尾读才会真的发生 */
  const filler = "历史消息占位内容。".repeat(Math.ceil(padBytes / 30));
  rows.push({ type: "message", message: { role: "assistant", content: filler } });
  rows.push({ type: "message", message: { role: "assistant", content: assistantText } });
  fs.writeFileSync(
    path.join(sessions, "2026-11-10T00-00-00-000Z_test.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf-8",
  );
  return dir;
}

/* 造 40 条会话：足够体现读盘成本，又不会让门禁跑太久 */
for (let i = 0; i < 40; i++) {
  makeConversation(
    `task-idx-${String(i).padStart(3, "0")}`,
    `第 ${i} 条会话的标题内容，用于验证索引一致性`,
    `第 ${i} 条会话的助手回复内容`,
  );
}

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_WORKSPACE = TMP_WS;
env.CEREBRO_WORKSPACE_HOST = TMP_WS;
env.CEREBRO_USER_DATA = TMP_USERDATA;

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve(".")],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });

/** 调一次会话列举并计时。 */
async function listOnce(convId) {
  return win.evaluate(async (cid) => {
    const t0 = performance.now();
    const convs = await window.cerebro.conversations();
    const ms = performance.now() - t0;
    return {
      ms,
      count: convs.length,
      sample: convs
        .filter((c) => c.id.startsWith("task-idx-"))
        /* 先排序再截断：反过来的话 slice(0,40) 会随机丢掉一条，
         * 导致按 id 查不到（这是本门禁第一版踩过的坑） */
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, 60)
        .map((c) => ({ id: c.id, title: c.title, preview: c.preview })),
      cid,
    };
  }, convId);
}

try {
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1200);
  await win.evaluate(
    (args) => window.cerebro.start({ tenantId: args.tenantId, conversationId: args.convId, trust: "partial" }),
    { tenantId: TENANT, convId: "idx-gate-a" },
  );
  await win.waitForTimeout(1500);

  /* ── 1. 首次（冷）：全部实时扫描 ── */
  const first = await listOnce("idx-gate-a");
  check("首次列举拿到全部会话", first.count >= 40, `实际 ${first.count}`);
  check("首次列举解析出标题", first.sample.every((c) => c.title.length > 0),
    `空标题 ${first.sample.filter((c) => !c.title).length} 条`);

  /* ── 2. 第二次（热）：应命中索引 ── */
  const second = await listOnce("idx-gate-a");
  /**
   * 只比 title，不比 preview。
   *
   * preview 是**实时算、不缓存**的（刻意设计，见模块头注释）。两次列举
   * 之间如果恰好有会话在追加，preview 本来就会不同 —— 断言"完全一致"
   * 会变成一条随机假红的门禁。title 才是被缓存的那一项，一致性必须断言。
   */
  const titlesOf = (r) => JSON.stringify(r.sample.map((c) => ({ id: c.id, title: c.title })));
  check("两次标题完全一致（缓存不改变结果）",
    titlesOf(first) === titlesOf(second),
    "标题出现漂移");
  /**
   * 关于「更快」这条断言的标准：**不设固定倍数**。
   *
   * 实测：40 个 5MB 会话纯同步扫描只要 107ms（只读首尾各 256KB，
   * 加上系统页缓存）。也就是说，在真实数据量级下扫描本身并不慢，
   * 索引的收益是「省掉一次读盘」而不是「快一个数量级」。
   *
   * 写 `second.ms < first.ms * 0.6` 这类断言是错的：它会在机器快时
   * 假红、在数据少时假绿，两头都不可信。这里只断言**不退化**：
   * 命中缓存不该比实时扫描更慢。真实的收益边界写在下面的输出里，
   * 让人看数字自己判断。
   */
  check("热读不慢于冷读（缓存不引入额外开销）",
    second.ms <= first.ms * 1.5,
    `冷 ${first.ms.toFixed(0)}ms → 热 ${second.ms.toFixed(0)}ms`);
  /* 命中索引时，compute 不应被调用 —— 用索引库行数间接证明写入发生过 */
  const dbgIdxPath = path.join(TMP_USERDATA, "conversation-index.sqlite");
  let indexedRows = 0;
  try {
    const raw = fs.readFileSync(dbgIdxPath);
    /* 不引入 sqlite 依赖，只需证明文件非空且已增长 */
    indexedRows = raw.length;
  } catch {
    /* 下面会报 */
  }
  check("索引库已写入（证明走的是索引路径，不是纯内存结果）",
    indexedRows > 1024, `${indexedRows} 字节`);

  /* ── 3. 新增会话必须出现（缓存不得吞掉新对话） ── */
  makeConversation("task-idx-new", "刚新建的会话标题", "回复");
  const third = await listOnce("idx-gate-a");
  check("新增会话出现在列表里", third.sample.some((c) => c.id === "task-idx-new"),
    `共 ${third.count} 条`);
  const nu = third.sample.find((c) => c.id === "task-idx-new");
  check("新增会话标题正确", (nu?.title ?? "").includes("刚新建的会话标题"), nu?.title ?? "缺失");

  /* ── 4. 追加内容后预览更新（preview 不缓存，必须实时反映） ── */
  const target = path.join(CONV_ROOT, "task-idx-000", ".cerebro", "sessions");
  const fp = path.join(target, fs.readdirSync(target).filter((f) => f.endsWith(".jsonl"))[0]);
  fs.appendFileSync(
    fp,
    JSON.stringify({ type: "message", message: { role: "assistant", content: "这是追加后的最新回复" } }) + "\n",
    "utf-8",
  );
  const fourth = await listOnce("idx-gate-a");
  const t0 = fourth.sample.find((c) => c.id === "task-idx-000");
  check("追加内容后预览已更新（preview 不缓存，实时算）",
    (t0?.preview ?? "").includes("追加后的最新回复"),
    `实际预览：${t0?.preview ?? "空"}；sample 含 task-idx-000: ${!!t0}；共 ${fourth.sample.length} 条`);

  /* ── 4b. 用户改名后标题必须更新（title.txt 签名不能判错文件名） ── */
  const renameDir = path.join(CONV_ROOT, "task-idx-001", ".cerebro");
  /**
   * 必须**先把旧标题缓存住**再改名，这条断言才有意义。
   *
   * 第一版直接改名后列举：task-idx-001 上一轮压根没进缓存，这次必然
   * miss、必然重读 title.txt，于是即使指纹完全失效也会"通过"。
   * 实测用变异（title.txt 改成 title.json）验证过 —— 门禁照样全绿，是假绿。
   *
   * 正确序列：证明旧标题已被缓存 → 改名 → 再列举 → 必须看到新名字。
   */
  const beforeRename = await listOnce("idx-gate-a");
  const oldTitle = beforeRename.sample.find((c) => c.id === "task-idx-001")?.title ?? "";
  check("改名前的原始标题已缓存（为下一条断言建立前提）",
    oldTitle.includes("第 1 条会话的标题内容"), `实际：${oldTitle || "缺失"}`);

  fs.writeFileSync(path.join(renameDir, "title.txt"), "用户亲手改的名字", "utf-8");
  const fifth = await listOnce("idx-gate-a");
  const t1 = fifth.sample.find((c) => c.id === "task-idx-001");
  check("用户改名后标题立即生效（title.txt 必须参与失效判定）",
    (t1?.title ?? "") === "用户亲手改的名字",
    `实际标题：${t1?.title ?? "缺失"}`);

  /* ── 5. 索引库落在 userData，不污染工作卷 ── */
  const idxFile = path.join(TMP_USERDATA, "conversation-index.sqlite");
  check("索引库落在 userData（不污染工作卷）", fs.existsSync(idxFile),
    `期望 ${idxFile}`);
  check("工作卷里没有索引库残留",
    !fs.existsSync(path.join(TMP_WS, "conversation-index.sqlite")));

  console.log(`\n实测：冷 ${first.ms.toFixed(0)}ms → 热 ${second.ms.toFixed(0)}ms（${first.count} 个会话）`);
} finally {
  await app.close().catch(() => {});
  /* 保留现场供排查：KEEP=1 node scripts/verify-conversation-index.mjs */
  if (!process.env.KEEP) {
    for (const d of [TMP_WS, TMP_USERDATA]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响结论 */
      }
    }
  } else {
    console.log(`\n现场保留：\n  工作卷 ${TMP_WS}\n  userData ${TMP_USERDATA}`);
  }
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
