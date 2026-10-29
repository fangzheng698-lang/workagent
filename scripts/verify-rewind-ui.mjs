/**
 * 回退菜单的 UI 门禁 —— 真实窗口里敲 `/rewind`，验证菜单真的能用。
 *
 * ## 为什么要单独验 UI，`verify:rewind` 不够吗
 *
 * 那条门禁验的是**后端链路**（IPC → runtime → 磁盘）。它全绿的时候，
 * 用户仍然可能看不到任何入口：命令没接进 `classifyOutgoing`、组件没渲染、
 * 或者 CSS 把按钮挤出可视区（`attach-chip` 踩过一模一样的坑）。
 *
 * 这里验的就是那三层「接上了没有」：
 *   1. `/rewind` 是否被识别成命令（而不是当普通文本发给模型）
 *   2. 菜单是否真的挂到 DOM 上（不是 state 变了但没渲染）
 *   3. 关键按钮是否**可点**（`elementFromPoint` 命中，不是只比坐标）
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

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "rw-ui-ud-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "rw-ui-ws-"));
const TARGET = path.join(WS, "note.txt");
fs.writeFileSync(TARGET, "ORIGINAL\n");

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox", "--disable-software-rasterizer"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_E2E: "1",
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/* ── ① 造一个检查点（走同一套 IPC，后面才有东西可退） ── */
const seeded = await page.evaluate(
  async (p) => window.cerebro?.e2eCheckpoint?.({
    prompt: "把 note.txt 改成 MODIFIED",
    writes: [{ tool: "write", path: p.target, content: "MODIFIED\n" }],
  }),
  { target: TARGET },
);
check("已造出检查点", seeded?.ok === true, JSON.stringify(seeded?.reason ?? seeded?.checkpointId ?? ""));

/* ── ② 输入 /rewind 并发送，菜单应弹出 ── */
const ta = await page.$(".composer-input");
check("找到输入框", Boolean(ta));
if (ta) {
  await ta.fill("/rewind");
  await page.keyboard.press("Enter");
}

/* 菜单是异步取的（要先 listCheckpoints），给一点时间 */
await page.waitForTimeout(2500);

const menu = await page.evaluate(() => {
  const panel = document.querySelector(".rewind-panel");
  if (!panel) return { found: false };
  const items = Array.from(document.querySelectorAll(".rewind-item"));
  const scopes = Array.from(document.querySelectorAll(".rewind-scope"));
  const confirmBtn = Array.from(document.querySelectorAll(".rewind-btn")).find((b) =>
    /确认回退/.test(b.textContent ?? ""),
  );
  const hitOf = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return Boolean(hit && (hit === el || el.contains(hit)));
  };
  return {
    found: true,
    items: items.length,
    firstLabel: items[0]?.textContent ?? "",
    scopes: scopes.length,
    scopeLabels: scopes.map((s) => (s.textContent ?? "").trim()),
    disabledScopes: scopes.filter((s) => s.disabled).length,
    confirmHit: hitOf(confirmBtn),
    closeHit: hitOf(document.querySelector(".rewind-x")),
    /* 覆盖层必须真的盖住背后 —— 否则用户能点到下面的输入框 */
    backdropCovers: (() => {
      const b = document.querySelector(".rewind-backdrop");
      if (!b) return false;
      const r = b.getBoundingClientRect();
      return r.width >= window.innerWidth - 1 && r.height >= window.innerHeight - 1;
    })(),
  };
});

check("`/rewind` 会弹出回退菜单", menu.found === true);
check("菜单列出了检查点", menu.items >= 1, `${menu.items} 项：${(menu.firstLabel ?? "").slice(0, 40)}`);
check("三档回退范围都在", menu.scopes === 3, JSON.stringify(menu.scopeLabels));
check("「确认回退」按钮可真实命中", menu.confirmHit === true);
check("关闭按钮可真实命中", menu.closeHit === true);
check("遮罩覆盖整屏（背后交互被挡住）", menu.backdropCovers === true);

/* ── ③ 点确认，文件应真的被还原 ── */
const beforeClick = fs.readFileSync(TARGET, "utf8").trim();
/**
 * 点确认前先确认按钮**可用**。
 *
 * 踩过：直接 `page.click` 在按钮 disabled 时会等 30 秒后抛 TimeoutError，
 * 整个脚本崩掉 —— 门禁不给结论、还拖慢流水线，最后往往被人跳过。
 * 明确判一次可用性，失败就干净报红。
 */
const confirmEnabled = await page.evaluate(() => {
  const b = Array.from(document.querySelectorAll(".rewind-btn")).find((x) =>
    /确认回退/.test(x.textContent ?? ""),
  );
  return Boolean(b && !b.disabled);
});
check("「确认回退」按钮处于可用状态", confirmEnabled === true);

if (menu.found && confirmEnabled) {
  await page.click(".rewind-btn.primary");
  await page.waitForTimeout(2500);
}
const afterClick = fs.readFileSync(TARGET, "utf8").trim();

check("点确认前文件是被改过的状态", beforeClick === "MODIFIED", beforeClick);
check("点确认后文件被还原成 ORIGINAL", afterClick === "ORIGINAL", afterClick);

const shown = await page.evaluate(() => {
  const r = document.querySelector(".rewind-result");
  return r ? (r.textContent ?? "").replace(/\s+/g, " ").trim() : null;
});
check("菜单里展示了逐文件结果", Boolean(shown && /还原|删除/.test(shown)), shown ?? "(无)");

/**
 * 结果里**不能出现内部报错**。
 *
 * 踩过：默认范围是「文件 + 对话」，而这类人工造的检查点没有会话树记录，
 * 于是结果里出现 `Entry cp-xxx not found` —— 文件明明退回去了，用户
 * 却看到一句像是失败的内部错误。修法是 UI 侧识别并禁用对话选项。
 */
check(
  "结果里没有暴露内部报错（Entry ... not found）",
  !/not found|Entry cp-/.test(shown ?? ""),
  shown ?? "(无)",
);

/* ── ④ Esc / 关闭按钮能收起 ── */
await page.evaluate(() => document.querySelector(".rewind-x")?.click());
await page.waitForTimeout(600);
const closed = await page.evaluate(() => !document.querySelector(".rewind-panel"));
check("关闭按钮能收起菜单", closed === true);

await app.close();
fs.rmSync(USER_DATA, { recursive: true, force: true });
fs.rmSync(WS, { recursive: true, force: true });

console.log("");
if (fails === 0) console.log("回退菜单 UI 门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
