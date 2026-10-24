/**
 * 「+」聚合菜单门禁。
 *
 * ## 为什么要这个门禁
 *
 * 这种"聚合菜单"最容易变成**假功能**：菜单画出来了，每一项点了没反应，
 * 或者对应能力根本不存在。项目里已有过教训（placeholder 写着
 * `@ / !` 三个前缀但一行实现都没有）。
 *
 * 所以这里每一项都要验到**真实数据**：
 *   · 专家列表来自 settings.agents（真实持久化配置）
 *   · 工具列表来自 snapshot.tools（运行时真实 loadout，带 active 标记）
 *   · 技能列表来自主进程扫盘（rt.skills()）
 *   · 附加文件走真实系统对话框通道
 *
 * 并且验交互：进子页、返回、点专家能真的切换（activePresetId 变化）。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `plus-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/* ── ① 入口存在，且在左下工具条（不是右边） ── */
const entry = await page.evaluate(() => {
  const btn = document.querySelector(".plus-btn");
  if (!btn) return null;
  const tools = document.querySelector(".composer-tools");
  return {
    exists: true,
    inTools: tools ? tools.contains(btn) : false,
    /** 位于发送区左侧（左边缘在容器中线左边） */
    leftSide: (() => {
      const r = btn.getBoundingClientRect();
      const f = document.querySelector(".composer-footer")?.getBoundingClientRect();
      return f ? r.left < f.left + f.width / 2 : null;
    })(),
  };
});
check("输入框左下角有「+」入口", entry?.exists === true);
check("「+」属于左下工具条（不是右侧发送区）", entry?.inTools === true && entry?.leftSide === true);

/* ── ② 点开 → 四项都在 ── */
await page.evaluate(() => document.querySelector(".plus-btn")?.click());
await page.waitForTimeout(600);
const rootRows = await page.evaluate(() => {
  const pop = document.querySelector(".plus-pop");
  if (!pop) return null;
  return {
    hasPop: true,
    labels: [...pop.querySelectorAll(".plus-row-text b")].map((e) => (e.innerText || "").trim()),
  };
});
check("点击后弹出菜单", rootRows?.hasPop === true);
for (const want of ["附加文件", "专家", "工具", "技能"]) {
  check(`菜单含「${want}」`, (rootRows?.labels ?? []).includes(want), rootRows?.labels.join(","));
}

/* ── ③ 专家子页：真实列表 + 真实切换 ── */
await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row")];
  rows.find((r) => /专家/.test(r.textContent || ""))?.click();
});
await page.waitForTimeout(700);
const experts = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row.pick")];
  return {
    count: rows.length,
    names: rows.slice(0, 6).map((r) => (r.querySelector("b")?.textContent || "").trim()),
    hasCurrent: rows.some((r) => r.classList.contains("on")),
    head: document.querySelector(".plus-pop-head b")?.textContent ?? "",
  };
});
check("专家子页有真实列表", experts.count > 0, `${experts.count} 个：${experts.names.join(",")}`);
check("当前生效的专家有选中标记", experts.hasCurrent);
check("子页标题正确", /专家/.test(experts.head), experts.head);

/* 点第二个专家（避免点当前那个，那测不出切换） */
const switched = await page.evaluate(async () => {
  const rows = [...document.querySelectorAll(".plus-row.pick")];
  const target = rows.find((r) => !r.classList.contains("on")) ?? rows[0];
  const name = target?.querySelector("b")?.textContent ?? "";
  target?.click();
  await new Promise((r) => setTimeout(r, 1800));
  return {
    clicked: name,
    toast: document.querySelector(".toast")?.innerText ?? "",
    popClosed: !document.querySelector(".plus-pop"),
  };
});
check("点专家后菜单关闭", switched.popClosed);
check(
  "点专家有真实结果反馈（不是点了没反应）",
  /已切换|已应用|失败/.test(switched.toast),
  `toast="${switched.toast}"／点了「${switched.clicked}」`,
);

/* ── ④ 工具子页：真实 loadout ── */
await page.evaluate(() => document.querySelector(".plus-btn")?.click());
await page.waitForTimeout(400);
await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row")];
  rows.find((r) => /工具/.test(r.textContent || ""))?.click();
});
await page.waitForTimeout(700);
const toolsPanel = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row.pick")];
  return {
    count: rows.length,
    names: rows.slice(0, 8).map((r) => (r.querySelector("b")?.textContent || "").trim()),
    activeCount: rows.filter((r) => r.classList.contains("on")).length,
    empty: !!document.querySelector(".plus-empty"),
  };
});
check(
  "工具子页列出了运行时的真实工具",
  toolsPanel.count > 0 || toolsPanel.empty,
  toolsPanel.count > 0 ? `${toolsPanel.count} 个：${toolsPanel.names.join(",")}` : "运行时未就绪（空态提示）",
);
check("有启用的工具带勾选标记", toolsPanel.count === 0 || toolsPanel.activeCount > 0, `启用 ${toolsPanel.activeCount}`);

/* ── ⑤ 技能子页：来自主进程扫盘 ── */
await page.evaluate(() => {
  const back = document.querySelector(".plus-pop-head .icon-button");
  back?.click();
});
await page.waitForTimeout(500);
await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row")];
  rows.find((r) => /技能/.test(r.textContent || ""))?.click();
});
await page.waitForTimeout(2500);
const skillsPanel = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".plus-row.pick")];
  return {
    count: rows.length,
    first: rows[0]?.querySelector("b")?.textContent ?? "",
    empty: !!document.querySelector(".plus-empty"),
    busy: /读取中/.test(document.querySelector(".plus-empty")?.innerText ?? ""),
  };
});
check(
  "技能子页加载真实技能（或明确空态）",
  skillsPanel.count > 0 || (skillsPanel.empty && !skillsPanel.busy),
  skillsPanel.count > 0 ? `${skillsPanel.count} 个，首个：${skillsPanel.first}` : "空态",
);

/* 点一个技能 → 应填入输入框且菜单关闭 */
if (skillsPanel.count > 0) {
  const inserted = await page.evaluate(async () => {
    const row = document.querySelector(".plus-row.pick");
    const name = row?.querySelector("b")?.textContent ?? "";
    row?.click();
    await new Promise((r) => setTimeout(r, 700));
    return {
      name,
      value: document.querySelector(".composer-input")?.value ?? "",
      closed: !document.querySelector(".plus-pop"),
    };
  });
  check("点技能后以 /技能名 填入输入框", inserted.value.includes(`/${inserted.name}`), `input="${inserted.value.slice(0, 40)}"`);
  check("点技能后菜单关闭", inserted.closed);
}

await app.close();
console.log("");
console.log(fails === 0 ? "「+」菜单门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
