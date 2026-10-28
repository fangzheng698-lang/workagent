/**
 * 事件链面板门禁：右侧「对话信息」必须把 trajectory 渲染成可读的链。
 *
 * ## 为什么必须验 DOM 而不只验 IPC
 *
 * trajectory() 返回数据 ≠ 面板画出来了。中间隔着：
 * hook 是否把它放进 return、面板是否选了它（不是 blocks）、
 * 类型标签/耗时是否渲染。任一处接错，用户看到的就是空的。
 * 实测就踩过：IPC 有 79 条事件，面板显示"0 步"。
 *
 * ## 数据来源
 *
 * 用真实历史会话（自动挑消息最多的），它的 trace.jsonl 里有真实工具调用。
 * 启动时用该会话 ID，面板一打开就应该有内容。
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
    // 没有工作区或读不到就当作没有候选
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
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const run = `chain-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: { ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: t.tenant, CEREBRO_CONVERSATION_ID: t.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace") },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/* 打开右侧面板的「对话信息」tab */
await page.evaluate(() => {
  const btn = [...document.querySelectorAll("button")].find((b) => /对话信息/.test(b.textContent || ""));
  btn?.click();
});
await page.waitForTimeout(1500);

const r = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".conv-timeline .tl-row")];
  return {
    rowCount: rows.length,
    sectionHasChain: [...document.querySelectorAll(".section-title")]
      .some((e) => /事件链/.test(e.textContent || "")),
    stepCount: [...document.querySelectorAll(".section-title")]
      .map((e) => e.textContent || "").find((x) => /事件链/.test(x)) ?? "",
    hasSeq: document.querySelectorAll(".tl-seq").length > 0,
    hasKind: document.querySelectorAll(".tl-kind").length > 0,
    kinds: [...new Set([...document.querySelectorAll(".tl-kind")].map((e) => e.textContent))],
    durCount: document.querySelectorAll(".tl-dur").length,
    sample: rows.slice(0, 5).map((x) => (x.innerText || "").replace(/\n/g, " ").slice(0, 60)),
  };
});

console.log("   ", JSON.stringify(r, null, 2));

check("面板有「事件链」区块", r.sectionHasChain);
check("事件链渲染出条目（不是 0 步）", r.rowCount > 0, `rows=${r.rowCount} ${r.stepCount}`);
check("每条带序号（链条顺序可读）", r.hasSeq);
check("每条带类型标签（你说/工具/思考/拦截…）", r.hasKind && r.kinds.length > 0, `kinds=${r.kinds.join(",")}`);
check("工具调用显示真实耗时", r.durCount > 0, `dur=${r.durCount}`);

await app.close();
console.log("");
console.log(fails === 0 ? "事件链面板门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
