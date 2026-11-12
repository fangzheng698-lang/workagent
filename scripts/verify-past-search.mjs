/**
 * verify-past-search —— "翻过去的会话"端到端门禁。
 *
 * ## 为什么必须有这条（2026-11-13）
 *
 * 这条链路上曾经断过一次，而且断得**完全无声**：
 *
 *   `pi-runtime.diaryPath()` 开头是 `if (!this.opts.tenantId) return ""`，
 *   而 personal 模式的 tenantId 本来就是空串。于是 `searchPastSessions`
 *   拿到的目录是空串、直接返回 `[]`，前端显示"没有命中"。
 *
 * 更误导的是：索引层本身**是好的**。单独把真实日记喂给 `RecallIndex`，
 * `pptx` 能命中 2 条；走运行时却 0 条。只测索引层的门禁会全绿，
 * 而用户什么都搜不到。
 *
 * 所以这条门禁**只测端到端**：真的启动应用、真的点进专家信息 tab、
 * 真的在输入框里敲字回车、真的数出 `.past-hit` 卡片。中间任何一层断了
 * 都会红，包括"IPC 通道没人调"这种纯接线问题（本文件存在的直接原因）。
 *
 * ## 判据为什么用"改述查询"
 *
 * 旧实现是逐行子串匹配：查询词必须与原文逐字一致。用原文搜索，
 * 即使退回旧的 grep 实现也会通过，门禁就失去了鉴别力。
 * 所以这里用 `pptx 生成`（原文是"用 pptxgenjs 生成真正的 .pptx"），
 * 词序与措辞都不同 —— 只有 FTS 层真的在工作才命中。
 *
 * ## 依赖真实日记
 *
 * 断言的是"用户机器上真实存在的历史"。若日记为空（全新安装），
 * 这里会跳过并明说原因，而不是伪造数据。**不造假数据**是这条门禁的底线：
 * 为了让它变绿往日记里塞测试条目，下次就再也不知道它测的是真是假。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const CONV = `past-search-gate-${Date.now()}`;
let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";

/* ── 0. 找到真实日记目录（与运行时同源口径，不写死租户名） ── */
const home = os.homedir();
const envRoot = process.env.CEREBRO_WORKSPACE_HOST;
const next = path.join(home, "CortexWorkspace");
const legacy = path.join(home, "CerebroWorkspace");
const root = envRoot || (fs.existsSync(next) ? next : fs.existsSync(legacy) ? legacy : next);
const userKey = (() => {
  try {
    const f = path.join(home, "Library", "Application Support", "cortex", "users.json");
    const u = JSON.parse(fs.readFileSync(f, "utf-8"));
    const active = (u.users ?? []).find((x) => x.id === u.activeUserId);
    return String(active?.workspaceKey ?? "").trim() || "local";
  } catch {
    return "local";
  }
})();
const DIARY_DIR = path.join(root, userKey, "diary");
const diaryFiles = fs.existsSync(DIARY_DIR)
  ? fs.readdirSync(DIARY_DIR).filter((n) => n.endsWith(".md"))
  : [];

console.log(`   工作区根：${root}`);
console.log(`   日记目录：${DIARY_DIR}（${diaryFiles.length} 个文件）`);

if (diaryFiles.length === 0) {
  console.log("⏭  没有日记文件，跳过（这是合法状态，不伪造数据来凑绿）");
  process.exit(0);
}

const app = await electron.launch({ executablePath: bin, args: [path.resolve(".")], env, timeout: 90000 });
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(2000);

try {
  await win.evaluate((conv) =>
    window.cerebro.start({ tenantId: "", conversationId: conv, trust: "partial" }), CONV);
  await win.waitForTimeout(3000);

  /* ── 1. 底层通道：改述查询必须命中，且带上来源与行号 ── */
  const raw = await win.evaluate(async () => {
    const a = await window.cerebro.searchHistory("pptx 生成");
    const b = await window.cerebro.searchHistory("绝不可能存在的查询词zzz");
    return {
      hit: { ok: a.ok, n: (a.hits ?? []).length, first: (a.hits ?? [])[0] ?? null },
      miss: { ok: b.ok, n: (b.hits ?? []).length },
    };
  });
  check("IPC 通道返回 ok", raw.hit.ok === true, JSON.stringify(raw.hit));
  check("改述查询有命中（证明走的是 FTS 而不是子串匹配）", raw.hit.n > 0, JSON.stringify(raw.hit));
  check(
    "命中带得出处（file + line）",
    Boolean(raw.hit.first?.file) && typeof raw.hit.first?.line === "number",
    JSON.stringify(raw.hit.first),
  );
  check("无关查询不返回噪声（空查询短路）", raw.miss.n === 0, JSON.stringify(raw.miss));

  /* ── 2. UI 入口：真的能点进去、敲字、看到卡片 ── */
  const ui = await win.evaluate(async () => {
    const clickByText = (t) => {
      const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent ?? "").trim() === t);
      if (b) { b.click(); return true; }
      return false;
    };
    if (!document.querySelector("aside.inspector")) {
      for (const ic of Array.from(document.querySelectorAll("button.icon-button"))) {
        const title = (ic.getAttribute("title") ?? "") + (ic.getAttribute("aria-label") ?? "");
        if (/面板|信息|inspector/i.test(title)) { ic.click(); break; }
      }
    }
    await new Promise((r) => setTimeout(r, 500));
    const opened = Boolean(document.querySelector("aside.inspector"));
    const tabbed = clickByText("专家信息");
    await new Promise((r) => setTimeout(r, 800));

    const inp = Array.from(document.querySelectorAll("input"))
      .find((i) => (i.placeholder ?? "").includes("上次那个构建报错"));
    if (!inp) return { opened, tabbed, found: false };

    /* React 受控输入：必须用原型上的 setter 再派发 input 事件，否则值不进 state */
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(inp, "pptx 生成");
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise((r) => setTimeout(r, 3000));

    const cards = Array.from(document.querySelectorAll(".past-hit")).map((el) => (el.textContent ?? "").slice(0, 60));
    const meta = Array.from(document.querySelectorAll(".past-hit-meta")).map((el) => (el.textContent ?? "").slice(0, 40));
    return { opened, tabbed, found: true, cards, meta };
  });

  check("右侧面板可打开", ui.opened === true, JSON.stringify(ui));
  check("「专家信息」tab 可切换", ui.tabbed === true, JSON.stringify(ui));
  check("检索输入框存在（前端入口真的挂上了）", ui.found === true, JSON.stringify(ui));
  check("界面上出现了命中卡片", (ui.cards ?? []).length > 0, JSON.stringify(ui.cards));
  check(
    "卡片上标注了出处（日期 + 行号）",
    (ui.meta ?? []).some((m) => /\d{4}-\d{2}-\d{2}/.test(m) && /行/.test(m)),
    JSON.stringify(ui.meta),
  );
} finally {
  try { app.process()?.kill("SIGKILL"); } catch { /* 已退出 */ }
}

console.log("");
if (fails === 0) {
  console.log("✅ 「翻过去的会话」端到端门禁全部通过");
  process.exit(0);
}
console.log(`${fails} 项失败`);
process.exit(1);
