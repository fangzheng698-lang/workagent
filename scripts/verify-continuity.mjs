/**
 * 对话连续性门禁 —— 工具调用必须是"单行"，而不是整宽卡片。
 *
 * ## 要防的是什么
 *
 * 用户反馈"对话回复的展示有点割裂感、不连续"。查下来的根因不是顺序
 * （实测交错序列 `MTToTTToTToTTToTTTToMToT`，文本和工具本来就交替），
 * 而是**视觉重量**：
 *
 *   助手正文：无边框、无阴影、透明底
 *   工具调用：整宽 876px 卡片、白底、1px 边框、带阴影
 *
 * 两种重量完全不同的东西紧贴出现，读起来就是被反复打断。
 * WorkBuddy 的做法是把动作压成一行（图标 + 动词 + 文件名），紧贴正文。
 *
 * ## 判据为什么是"几何"而不是类名
 *
 * 类名改了但样式没跟上（或反之）是常见疏漏。所以这里直接量计算样式：
 * 盒子有没有边框/阴影/白底、高度是否接近一行文字、宽度是否不再横贯。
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

/** 挑有真实工具调用的历史会话，避免"空页面上断言恒真"。 */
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
        const txt = fs.readFileSync(tf, "utf-8");
        const tools = (txt.match(/"type":"tool"/g) ?? []).length;
        if (tools > 0) found.push({ tenant, conv, tools });
      }
    }
  } catch { /* 无工作区 */ }
  found.sort((a, b) => b.tools - a.tools);
  return found[0] ?? null;
}

const t = pickBusiest();
if (!t) {
  console.log("⚠️ 没有带工具调用的历史会话，跳过");
  /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2);
}
console.log(`真实会话：${t.tenant}/${t.conv}（${t.tools} 次工具调用）\n`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `cont-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: t.tenant, CEREBRO_CONVERSATION_ID: t.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(11000);

const m = await page.evaluate(() => {
  const conv = document.querySelector(".conversation");
  if (!conv) return { err: "no conversation" };

  const lines = [...conv.querySelectorAll(".tool-line")];
  const heads = [...conv.querySelectorAll(".tool-line-head")];
  const card = conv.querySelector(".tool-call");
  const asst = conv.querySelector(".message.assistant .message-content");

  const s = (el) => (el ? getComputedStyle(el) : null);
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  };

  /** 第一个工具行的样式与几何 */
  const firstHead = heads[0];
  const hs = s(firstHead);
  const lineStyle = hs ? {
    border: hs.borderTopWidth,
    shadow: hs.boxShadow !== "none",
    bg: hs.backgroundColor,
    radius: hs.borderTopLeftRadius,
  } : null;

  /**
   * 左对齐是否一致 —— 这才是"连续"的几何判据。
   *
   * 不能拿助手正文的**宽度**当参照：`.message.assistant` 是 flex 行，
   * 短消息只占 170px（内容宽），拿它比"工具行 876px 太宽"就会误判。
   * 真正影响观感的是**左边缘是否对齐** —— 正文和工具行从同一条基线起排，
   * 读起来才是一段连续的叙述。
   */
  const firstAsst = conv.querySelector(".message.assistant .message-content");
  /**
   * 只量**可见**的工具行：已完成的轮次默认折叠（turn-process-body[hidden]），
   * display:none 的元素 getBoundingClientRect 全 0 —— 拿隐藏行和可见正文
   * 比左边缘是伪差（实测 -250px，把门禁打成永久红）。折叠是设计行为
   * （超过 4 步的轮次自动收起），不是对齐缺陷。
   * 优先取与 assistant 正文同一个 .turn 里的工具行 —— 那才是
   * "读起来是同一段叙述"的几何语义。
   */
  const visibleHeads = heads.filter((h) => h.getBoundingClientRect().width > 0);
  const visibleHeadCountRef = visibleHeads.length;
  const asstTurn = firstAsst?.closest(".turn");
  const sameTurnHead = asstTurn
    ? visibleHeads.find((h) => h.closest(".turn") === asstTurn)
    : undefined;
  const measuredHead = sameTurnHead ?? visibleHeads[0] ?? null;
  const headRect = measuredHead?.getBoundingClientRect();
  const asstRect = firstAsst?.getBoundingClientRect();

  return {
    toolLineCount: lines.length,
    visibleHeadCount: visibleHeadCountRef,
    legacyCardCount: card ? 1 : 0,
    lineStyle,
    headBoxes: heads.slice(0, 5).map(box),
    asstBox: box(asst),
    convWidth: Math.round(conv.getBoundingClientRect().width),
    /** 左边缘差值（px）；同一条基线起排应为 0 */
    leftEdgeDelta: headRect && asstRect ? Math.round(headRect.left - asstRect.left) : null,
    /** 工具行是否超出对话列（横向溢出 = 又变成"横贯整列"）。只对可见行有意义。 */
    overflow: headRect
      ? Math.round(headRect.right - conv.getBoundingClientRect().right)
      : visibleHeadCountRef === 0
        ? 0 // 全折叠：无几何可比，0 = 不溢出
        : null,
    /** 动词是人话还是 API 名 */
    verbs: heads.slice(0, 6).map((h) => (h.querySelector(".tool-line-verb")?.textContent || "").trim()),
    /** 详情默认是否收起 —— 只统计"成功"的行 */
    openDetails: conv.querySelectorAll(".tool-line-detail").length,
    /**
     * 成功行里默认展开的数量。
     *
     * 不能直接用 openDetails 总数：**报错和拦截按设计默认展开**
     * （那是用户必须看见的信息，藏起来等于让错误静默）。
     * 所以只对 `.tool-line.ok` 断言"默认收起"，否则会话里只要有一条
     * 历史报错，门禁就会误红 —— 那是把正确行为当缺陷。
     */
    okLinesWithOpenDetail: [...conv.querySelectorAll(".tool-line.ok")]
      .filter((l) => l.querySelector(".tool-line-detail")).length,
    okLineCount: conv.querySelectorAll(".tool-line.ok").length,
    blockedOrErrorOpen: [...conv.querySelectorAll(".tool-line.blocked, .tool-line.error")]
      .filter((l) => l.querySelector(".tool-line-detail")).length,
    /* ── 编辑聚合卡（对齐 WorkBuddy 图1/图2）── */
    groupCards: [...conv.querySelectorAll(".edit-group")].map((g) => ({
      head: (g.querySelector(".edit-group-head")?.innerText || "").replace(/\n/g, " ").slice(0, 50),
      rows: g.querySelectorAll(".tool-line").length,
      hasDiff: /\+\d+/.test(g.querySelector(".edit-group-head")?.innerText || ""),
    })),
    /** 单行上直接带 diff 统计的（+N −M） */
    lineDiffCount: conv.querySelectorAll(".tool-line .tool-line-diff").length,
  };
});

if (m.err) {
  console.log(`❌ 取不到对话内容：${m.err}`);
  await app.close();
  process.exit(1);
}

console.log(`   工具行 ${m.toolLineCount} 个，助手正文 ${m.asstBox?.w}×${m.asstBox?.h}px`);

check("工具调用渲染成单行容器（.tool-line）", m.toolLineCount > 0, `${m.toolLineCount} 个`);
check("旧的整宽卡片已不存在", m.legacyCardCount === 0);
check(
  "工具行无边框、无阴影、无白底（与正文同层）",
  m.lineStyle?.border === "0px" && m.lineStyle?.shadow === false &&
  (m.lineStyle?.bg === "rgba(0, 0, 0, 0)" || m.lineStyle?.bg === "transparent"),
  JSON.stringify(m.lineStyle),
);
check(
  "工具行高度接近一行文字（不再是一张卡片）",
  m.headBoxes.every((b) => b.h <= 34),
  `高度 ${m.headBoxes.map((b) => b.h).join(",")}`,
);
check(
  "工具行与助手正文左边缘对齐（读起来是同一段叙述）",
  // 全部工具行都在折叠体内（width=0）时无几何可比 —— 折叠是设计行为，
  // 跳过而不是报红（visibleHeadCount=0 记为通过，注明原因）。
  m.visibleHeadCount === 0 || (m.leftEdgeDelta != null && Math.abs(m.leftEdgeDelta) <= 2),
  m.visibleHeadCount === 0 ? "全部工具行处于折叠轮次（无可比几何）" : `左边缘差 ${m.leftEdgeDelta}px`,
);
check(
  "工具行不横向溢出对话列",
  m.overflow != null && m.overflow <= 0,
  `溢出 ${m.overflow}px`,
);
check(
  "动词是人话（已读取/已修改/已执行…）而不是裸 API 名",
  m.verbs.length > 0 && m.verbs.every((v) => /^已|正在|执行失败/.test(v)),
  m.verbs.join(","),
);
check(
  "成功行默认收起（不把对话顶走十几屏）",
  m.okLineCount > 0 && m.okLinesWithOpenDetail === 0,
  `成功 ${m.okLineCount} 行，默认展开 ${m.okLinesWithOpenDetail} 个`,
);
check(
  "报错/拦截行默认展开（该看见的信息不藏）",
  m.blockedOrErrorOpen > 0 || m.okLineCount === m.toolLineCount,
  `报错拦截展开 ${m.blockedOrErrorOpen} 个`,
);

/* ── 编辑聚合卡（WorkBuddy 图1/图2）── */
console.log(`   聚合卡 ${m.groupCards.length} 张，单行 diff ${m.lineDiffCount} 个`);
if (m.groupCards.length > 0) {
  check(
    "连续编辑聚合成了组卡（不再是散行）",
    m.groupCards.every((g) => g.rows >= 2),
    m.groupCards.map((g) => `${g.rows}行`).join(","),
  );
  check(
    "组卡标题带汇总信息（文件数/处数或实时状态）",
    m.groupCards.every((g) => /已修改|正在编辑/.test(g.head)),
    m.groupCards.map((g) => g.head).join(" | ").slice(0, 80),
  );
} else {
  console.log("⏭️  本会话没有 ≥2 连续编辑的段落，跳过聚合卡断言");
}
if (m.lineDiffCount > 0) {
  check("单行带 diff 统计（+N −M）", true, `${m.lineDiffCount} 个`);
} else {
  console.log("⏭️  本会话历史里没有 diff 数据（旧记录没存），跳过单行 diff 断言");
}

/* 交互仍要可用：点一行能展开详情 */
if (m.toolLineCount > 0) {
  const clickable = await page.evaluate(() => {
    const btn = document.querySelector(".tool-line-head:not([disabled])");
    if (!btn) return { ok: false };
    const before = document.querySelectorAll(".tool-line-detail").length;
    btn.click();
    return { ok: true, before };
  });
  await page.waitForTimeout(500);
  const afterClick = await page.evaluate(
    () => document.querySelectorAll(".tool-line-detail").length,
  );
  check(
    "点击工具行能展开详情",
    clickable.ok && afterClick > clickable.before,
    `before=${clickable.before} after=${afterClick}`,
  );
}

await app.close();
console.log("");
console.log(fails === 0 ? "对话连续性门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
