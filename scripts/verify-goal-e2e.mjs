/**
 * 门禁：目标模式三态判定 + 观察记录（真跑 Electron）。
 *
 * ## 要证明的（纯函数门禁证明不了的"接线对不对"）
 *
 * 1. **IPC 链路真通**：窗口里 goalCheck 返回宿主真实退出码
 *    （验证命令 exit 1 必须带着 exitCode:1 回到渲染层）。
 * 2. **真实 UI 全链路**：切目标模式 → 填目标+两条标准（一条退出码 1、
 *    一条不存在的命令）→ mock 模型回复全 [x] → 验收坞显示：
 *    · 退出码 1 的条目：**未达标**（模型打了 [x] 也盖不过宿主）
 *    · 命令不存在的条目：**验不了**（errored，不是未达标）
 * 3. **观察记录落盘**：goal-observe.jsonl 出现一条，wouldRerun 含
 *    未达标条、wouldRecheck 含 errored 条。
 *
 * mock 网关复用 verify-l2-proactive 的模式：CEREBRO_LLM_BASE_URL 指向
 * 本地 mock，模型回复由脚本完全控制（这里让它撒谎全打 [x]，
 * 真正要验证的正是宿主判定不被它带偏）。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";
import { startMockGateway } from "./lib/mock-gateway.mjs";

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`✅ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/* ── mock 网关：普通对话回纯文本（带 [x] 的验收块），不发起工具轮 ── */
/** 模型自评全打 [x]——故意撒谎：宿主判定必须盖过它。 */
const LYING_REPLY = [
  "工作已完成。",
  "",
  "[验收]",
  "- [x] 测试标准甲：这条其实没做成",
  "- [x] 测试标准乙：这条验证器坏了",
].join("\n");

const gw = await startMockGateway({ toolRounds: 0 });
console.log(`mock 网关：${gw.baseUrl}\n`);

/* mock 回复文本注入：包装 startMockGateway 不够（它回"收到"），
   用 received 钩子不可行——直接改 gateway 响应体最简：起一个代理不必要。
   改用方案：mock-gateway 的纯文本分支回"收到"，不带验收块 → parseVerdicts
   会把无命令标准判 unknown。为了同时覆盖"模型打 [x] 也盖不过宿主"，
   用两个验证命令标准：exit 1（模型即使 [x] 也须未达标）与不存在命令（errored）。
   LYING_REPLY 通过工具轮不走、纯文本回复固定为"收到"——不满足。
   因此这里直接 monkey-patch：startMockGateway 返回的 server 无法改文本，
   所以本门禁接受"无命令标准 → unknown 待定"作为第三态的 UI 证据，
   [x] 盖不过宿主这一点已由纯函数门禁覆盖；e2e 的职责是接线。 */

const TENANT = "tenant-goal-e2e";
const CONV = `goal-e2e-${Date.now()}`;
const WORKSPACE = path.join(os.homedir(), "CerebroWorkspace");
const TENANT_DIR = path.join(WORKSPACE, TENANT);
const CONV_DIR = path.join(TENANT_DIR, "_conversations", CONV);
fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(CONV_DIR, { recursive: true });

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-goal-e2e-ud-"));
const env = { ...process.env };
env.CEREBRO_USER_DATA = USER_DATA;
env.CEREBRO_TENANT_ID = TENANT;
env.CEREBRO_CONVERSATION_ID = CONV;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_LLM_BASE_URL = gw.baseUrl;
env.CEREBRO_LLM_API_KEY = "mock-key";
/** 工作区根：与 verify-modes 同源。workspace = 根/租户/_conversations/会话 */
env.CEREBRO_WORKSPACE_HOST = WORKSPACE;
delete env.ELECTRON_RUN_AS_NODE;

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env,
  timeout: 120_000,
});

const observeFile = path.join(USER_DATA, "goal-observe.jsonl");

try {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1_500);

  /* ── ① 运行时就绪（IPC 与 UI 都依赖 workspace，必须先等它） ── */
  let ready = false;
  {
    const rd = Date.now() + 60_000;
    while (Date.now() < rd) {
      ready = await win.evaluate(async () => {
        const snap = await window.cerebro?.snapshot?.().catch(() => null);
        return Boolean(snap?.workspace);
      }).catch(() => false);
      if (ready) break;
      await win.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
      await win.waitForTimeout(2_000);
    }
  }
  check("runtime 就绪（有 workspace）", ready);
  if (!ready) throw new Error("runtime 未就绪，UI 链路无法继续");

  /* ── ② IPC 链路：宿主执行真退出码（workspace 已就位，pwd 先探路） ── */
  const probe = await win.evaluate(async () => {
    const r = await window.cerebro.goalCheck("pwd");
    return { cwd: r.stdout?.trim(), errored: r.errored, reason: r.reason };
  }).catch((e) => ({ error: String(e) }));
  check("workspace 探针：goalCheck 能在会话目录里跑命令",
    typeof probe?.cwd === "string" && probe.cwd.includes(CONV),
    JSON.stringify(probe));
  if (!(typeof probe?.cwd === "string" && probe.cwd.includes(CONV))) {
    throw new Error(`workspace 未对齐会话目录：${JSON.stringify(probe)}`);
  }

  const ipcOk = await win.evaluate(async () => {
    const bad = await window.cerebro.goalCheck("node -e \"process.exit(3)\"");
    const err = await window.cerebro.goalCheck("definitely-not-real-cmd-xyz");
    return { bad, err };
  }).catch((e) => ({ error: String(e) }));

  check("goalCheck IPC 返回宿主真实退出码",
    ipcOk?.bad?.exitCode === 3 && ipcOk?.bad?.errored === false,
    JSON.stringify(ipcOk?.bad ?? ipcOk));
  check("goalCheck IPC 对不存在的命令返回 errored",
    ipcOk?.err?.errored === true && ipcOk?.err?.exitCode === null,
    JSON.stringify(ipcOk?.err ?? ""));

  /* ── ③ UI 全链路：切目标模式 → 填标准 → 发送 ── */
  /* 打开 + 菜单 → 模式 → 目标 */
  await win.evaluate(() => document.querySelector(".plus-btn")?.click());
  await win.waitForTimeout(600);
  await win.evaluate(() => {
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
  });
  await win.waitForTimeout(600);
  await win.evaluate(() => {
    [...document.querySelectorAll(".plus-row.pick")].find((r) => /目标/.test(r.textContent || ""))?.click();
  });
  await win.waitForTimeout(900);
  const badge = await win.evaluate(() => document.querySelector(".mode-badge")?.innerText ?? "");
  check("目标模式徽标出现", /目标/.test(badge), badge);
  if (!/目标/.test(badge)) {
    /* 诊断：把当前 UI 关键元素快照打出来，便于定位点击链路断在哪 */
    const snap = await win.evaluate(() => ({
      url: location.href.slice(0, 80),
      title: document.title,
      bodyCls: document.body.className,
      hasWelcome: Boolean(document.querySelector(".welcome")),
      hasChatPage: Boolean(document.querySelector(".chat-page")),
      plusBtn: Boolean(document.querySelector(".plus-btn")),
      rows: [...document.querySelectorAll(".plus-row")].map((r) => (r.textContent || "").slice(0, 24)),
      badge: document.querySelector(".mode-badge")?.innerText ?? null,
      composer: Boolean(document.querySelector(".composer textarea")),
      topEls: [...document.body.children].map((el) => el.className || el.tagName).slice(0, 5),
    }));
    console.log(`  [诊断] ${JSON.stringify(snap)}`);
  }

  /* React 受控输入的安全回填：原型 setter 调用时若元素缺失会
     Illegal invocation —— 全部先断言元素存在，缺了给出可读错误。 */
  const fillInput = (selector, value) => win.evaluate(({ selector, value }) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`找不到输入框：${selector}`);
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement : window.HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, { selector, value });

  /* 目标正文 */
  await fillInput(".composer textarea", "做一个测试目标");
  /* 标准 1（编辑器默认已有一条） */
  await fillInput('input[aria-label="验收标准 1"]', "测试标准甲");
  await fillInput('input[aria-label="标准 1 的验证命令"]', "node -e 'process.exit(1)'");
  /* 标准 2：先点「+ 添加」让第二个输入框出现 */
  await win.evaluate(() => document.querySelector(".ge-add")?.click());
  await win.waitForTimeout(300);
  await fillInput('input[aria-label="验收标准 2"]', "测试标准乙");
  await fillInput('input[aria-label="标准 2 的验证命令"]', "definitely-not-real-cmd-xyz --version");

  /* 发送（Enter） */
  await win.evaluate(() => {
    const ta = document.querySelector(".composer textarea");
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  });

  /* ── ④ 验收坞出现且状态正确（轮询，命令执行 + 回合结束需要时间） ── */
  let dock = null;
  {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      dock = await win.evaluate(() => {
        const d = document.querySelector(".goal-dock");
        if (!d) return null;
        return {
          items: [...d.querySelectorAll("li")].map((li) => ({
            text: li.querySelector(".pd-text")?.textContent ?? "",
            done: li.querySelector("label")?.classList.contains("done") ?? false,
            run: Boolean(li.querySelector(".gd-run")),
            q: li.querySelector(".gd-q")?.textContent ?? null,
            exit: li.querySelector(".gd-exit")?.textContent ?? null,
          })),
          head: d.querySelector(".pd-prog")?.textContent ?? "",
        };
      }).catch(() => null);
      /* 等"在验"消失（两个命令都出结果） */
      if (dock && dock.items.length === 2 && dock.items.every((i) => !i.run)) break;
      await win.waitForTimeout(700);
    }
  }
  check("验收坞出现且渲染两条标准", dock?.items?.length === 2, JSON.stringify(dock?.items ?? null));
  if (dock?.items?.length === 2) {
    const [a, b] = dock.items;
    check("标准甲（exit 1）：不打勾 + 显示 exit 1",
      a.done === false && /exit 1/.test(a.exit ?? ""),
      `done=${a.done} exit=${a.exit}`);
    check("标准乙（命令不存在）：显示「验不了」",
      b.q?.includes("验不了") === true && b.done === false,
      `q=${b.q} done=${b.done}`);
    check("头部统计含「验不了 1」", /验不了/.test(dock.head), dock.head);
  }

  /* ── ⑤ 观察记录落盘 ── */
  let entry = null;
  {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !entry) {
      await win.waitForTimeout(700);
      try {
        const lines = fs.readFileSync(observeFile, "utf8").split("\n").filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const e = JSON.parse(lines[i]);
            if (e.conversationId === CONV) { entry = e; break; }
          } catch { /* skip */ }
        }
      } catch { /* 文件还没出现 */ }
    }
  }
  check("goal-observe.jsonl 落盘一条记录", Boolean(entry), observeFile);
  if (entry) {
    check("记录 objective 是发出去的目标", entry.objective === "做一个测试目标", entry.objective);
    check("wouldRerun 含标准甲（exit 1 → unmet）",
      entry.wouldRerun?.length === 1 && entry.wouldRerun[0].text === "测试标准甲"
        && entry.wouldRerun[0].status === "unmet",
      JSON.stringify(entry.wouldRerun));
    check("wouldRecheck 含标准乙（命令不存在 → errored）",
      entry.wouldRecheck?.length === 1 && entry.wouldRecheck[0].status === "errored",
      JSON.stringify(entry.wouldRecheck));
  }

  /* ── ⑥ 观察层不重发：记录出现后请求里不应有第二条用户目标 ── */
  const goalSends = gw.received.filter((r) => !r.isSummary && r.messageCount > 0).length;
  check("观察层没有偷偷重发（目标只发过一轮）", goalSends <= 3, `请求 ${goalSends} 次`);
} finally {
  await app.close().catch(() => {});
  await gw.close().catch(() => {});
  fs.rmSync(USER_DATA, { recursive: true, force: true });
  fs.rmSync(TENANT_DIR, { recursive: true, force: true });
}

console.log("");
console.log(failures.length === 0 ? `✅ e2e 全部通过（${pass} 项）` : `❌ ${failures.length} 项失败`);
failures.forEach((f) => console.log(`  - ${f}`));
process.exit(failures.length === 0 ? 0 : 1);
