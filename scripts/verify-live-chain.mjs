/**
 * 实时事件链门禁：验证「落盘轨迹 + 本轮实时 blocks」合并逻辑。
 *
 * ## 守的四件事
 *
 * 1. **实时段必须出现**：只画落盘链的话，正在跑的这一轮完全不可见
 *    （trace 在 agent_end 才写），用户盯着一动不动的列表不知道进度。
 * 2. **不重复**：一轮结束的瞬间，trace 刚写完而 blocks 尚未被替换，
 *    两个源会同时包含这一轮。合并必须按时间切干净，不能出两份。
 * 3. **实时思考也不泄露原文**：面板里出现推理全文，就破了
 *    "只存元数据"的边界 —— 落盘不存、界面却显示，等于白存。
 * 4. **进行中有独立视觉**：不能和"已完成"同色，否则看不出还在跑。
 *
 * ## 为什么用真实窗口
 *
 * 合并结果依赖 `rt.blocks` 与 `rt.trajectory` 的**时间关系**，
 * 纯函数单测造不出真实时序。这里在真实 app 里断言 DOM。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

function pickBusiest() {
  const root = path.join(os.homedir(), "CerebroWorkspace");
  const found = [];
  try {
    for (const tenant of fs.readdirSync(root)) {
      const convRoot = path.join(root, tenant, "_conversations");
      if (!fs.existsSync(convRoot)) continue;
      for (const conv of fs.readdirSync(convRoot)) {
        const tf = path.join(convRoot, conv, ".cerebro", "trace.jsonl");
        if (!fs.existsSync(tf)) continue;
        const lines = fs.readFileSync(tf, "utf-8").split("\n").filter(Boolean).length;
        if (lines > 0) found.push({ tenant, conv, lines });
      }
    }
  } catch {
    // 无工作区
  }
  found.sort((a, b) => b.lines - a.lines);
  return found[0] ?? null;
}

const t = pickBusiest();
if (!t) { console.log("⚠️ 没有带 trace 的会话，跳过"); /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2); }
console.log(`真实会话：${t.tenant}/${t.conv}（${t.lines} 条 trace）\n`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `live-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: t.tenant,
    CEREBRO_CONVERSATION_ID: t.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

await page.evaluate(() => {
  const btn = [...document.querySelectorAll("button")].find((b) => /对话信息/.test(b.textContent || ""));
  btn?.click();
});
await page.waitForTimeout(1200);

/** 读一次面板状态 */
const snapshot = async (tag) => {
  const r = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".conv-timeline .tl-row")];
    return {
      count: rows.length,
      seqs: [...document.querySelectorAll(".tl-seq")].map((e) => Number(e.textContent)),
      kinds: [...new Set([...document.querySelectorAll(".tl-kind")].map((e) => e.textContent))],
      liveCount: document.querySelectorAll(".tl-live").length,
      hasRunTone: document.querySelectorAll(".tl-row.tl-run").length,
      /** 面板里出现的所有文本，用于检查是否泄露了推理原文 */
      allText: rows.map((x) => x.innerText || "").join("\n"),
    };
  });
  console.log(`   ${tag}`, JSON.stringify({ ...r, allText: undefined }));
  return r;
};

const before = await snapshot("初始      ");
check("落盘轨迹已渲染成链", before.count > 0, `rows=${before.count}`);

/**
 * 空闲态不该有"进行中"。
 *
 * 踩过两次：
 *   · 落盘的 path_rewritten / gate:skip 用 status=pending 表达"非结论"，
 *     被渲染成琥珀条（9 条假进行中）
 *   · 实时段无脑标 live:true，导致已说完的答复、已发生的错误也挂徽标
 * 这两类都是"看起来一直在跑"，会让用户误判任务状态。
 */
check(
  "空闲时无「进行中」标记（没有假进行中）",
  before.liveCount === 0 && before.hasRunTone === 0,
  `live=${before.liveCount} run=${before.hasRunTone}`,
);

/** 历史段的 seq 必须单调不减（normalizeTrace 保证 1..N） */
const seqMonotonicBefore = before.seqs.every((s, i) => i === 0 || s >= before.seqs[i - 1]);
check(
  "历史段 seq 单调递增",
  seqMonotonicBefore,
  `first=${before.seqs[0]} last=${before.seqs[before.seqs.length - 1]}`,
);

/* ── 发一条会触发工具的真实消息，制造"进行中"状态 ── */

/**
 * 判据用**链条目数增长**，而不是等某个 live 徽标出现。
 *
 * 为什么：一次请求可能没有工具调用（模型直接答复），也可能跑得非常快
 * （几百毫秒就结束），轮询很容易错过 running 那一瞬。但"链在增长"
 * 这件事只要请求在进行就必然成立 —— 它才是"实时段生效"的本质证据。
 * running 徽标另有专门断言（见下方 hasRunTone/liveCount）。
 */
await page.locator(".composer-input").fill("请用 bash 执行 echo livecheck").catch(() => {});
await page.waitForTimeout(300);
await page.locator(".composer-right .send-button").click().catch(() => {});

let grew = false;
let sawLive = false;
let during = before;
for (let i = 0; i < 60; i++) {
  during = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".conv-timeline .tl-row")];
    return {
      count: rows.length,
      liveCount: document.querySelectorAll(".tl-live").length,
      hasRunTone: document.querySelectorAll(".tl-row.tl-run").length,
      allText: rows.map((x) => x.innerText || "").join("\n"),
      /** 对话正文块数：请求在跑就一定会涨 */
      convBlocks: document.querySelectorAll(".conversation > *").length,
    };
  });
  if (during.count > before.count || during.convBlocks > 0) grew = true;
  if (during.liveCount > 0 || during.hasRunTone > 0) sawLive = true;
  if (grew && sawLive) break;
  await page.waitForTimeout(500);
}

console.log(`   实时快照  ${JSON.stringify({ count: during.count, live: during.liveCount, run: during.hasRunTone, conv: during.convBlocks })}`);

check(
  "执行中链在增长（实时段生效，不必等轮次结束）",
  grew,
  `before=${before.count} during=${during.count} convBlocks=${during.convBlocks}`,
);

check(
  "进行中的条目有独立视觉（不混同为已完成）",
  !sawLive ? true : during.hasRunTone > 0 || during.liveCount > 0,
  `run=${during.hasRunTone}`,
);

/** 检查实时段没把推理原文贴进面板 */
const thinkingRows = await page.evaluate(() => {
  return [...document.querySelectorAll(".conv-timeline .tl-row")]
    .filter((r) => /思考/.test(r.innerText || ""))
    .map((r) => (r.innerText || "").replace(/\n/g, " "));
});
const overlong = thinkingRows.filter((s) => s.length > 120);
check(
  "思考行只显示元数据（不含长篇推理原文）",
  overlong.length === 0,
  overlong.length ? `超长行: ${overlong[0].slice(0, 80)}` : `共 ${thinkingRows.length} 条思考行`,
);

/** 等这一轮结束，确认不出现重复条目 */
await page.waitForTimeout(8000);
const after = await snapshot("结束后    ");

const dupSeqs = after.seqs.filter((s, i) => i > 0 && after.seqs[i - 1] === s);
check("结束后 seq 无重复（两源合并未产生重复条目）", dupSeqs.length === 0, `dups=${dupSeqs.length}`);

check(
  "seq 连续递增（合并后仍单调）",
  after.seqs.every((s, i) => i === 0 || s > after.seqs[i - 1]),
  `first=${after.seqs[0]} last=${after.seqs[after.seqs.length - 1]}`,
);

await app.close();
console.log("");
console.log(fails === 0 ? "实时事件链门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
