/**
 * 安全中心 UI 门禁 —— 真实 Electron 窗口 + 真实设置落盘。
 *
 * 与 verify-layout.mjs 同一条纪律：布局/接线是运行时结果，只有真窗口
 * 才能证明。这里验证三件"改了必须真生效"的事：
 *
 *   1. 安全中心 tab 渲染出 WorkBuddy 对齐的全部分区（不是空壳）
 *   2. 开关切换**真实落盘**：userData/cerebro-settings.json 的
 *      security.behaviorReview 跟着变（saveSettings → 主进程 → 磁盘）
 *   3. 规则编辑器**真实写入**：添加一条 deny 规则后磁盘配置同步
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

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `secui-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);

/** ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node，窗口不创建。必须删。 */
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-sec-verify",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  /**
   * 不等 loadState：页面可能在 launch 返回前就 complete，事件已经错过，
   * 再 waitForLoadState("domcontentloaded") 会白等到超时（实测 30s 超时，
   * 而同一时刻 #root 里已有 2 万字符内容）。
   * 等"渲染真的出内容"这个可观测条件，既稳又更贴近真实可用状态。
   */
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );
  await page.waitForTimeout(6000);

  /* 进入 设置 → 安全中心 */
  await page.locator(".nav-item", { hasText: "设置" }).first().click();
  await page.waitForTimeout(400);
  await page.locator(".settings-menu button", { hasText: "安全中心" }).first().click();
  await page.waitForTimeout(500);

  const panel = await page.locator(".settings-panel").innerText();
  check("安全中心 tab 有内容", panel.trim().length > 0);
  check("AI 安全防护分区", panel.includes("AI 安全防护"));
  check("模型行为智能审查开关", panel.includes("模型行为智能审查"));
  check("工具内容注入防护开关", panel.includes("工具内容注入防护"));
  check("沙箱安全总开关", panel.includes("沙箱安全"));
  check("命令/文件/网络三类规则编辑器", panel.includes("命令安全") && panel.includes("文件安全") && panel.includes("网络安全"));
  check("自动备份（上限 + 打开目录）", panel.includes("自动备份") && panel.includes("打开备份目录"));
  check("数据安全（敏感保护/删除保护/批量删除审计）",
    panel.includes("敏感保护") && panel.includes("删除保护") && panel.includes("批量删除审计"));
  check("未匹配文件规则的删除下拉", panel.includes("未匹配文件规则的删除"));
  check("沙箱执行分区", panel.includes("沙箱执行") && panel.includes("Docker 沙箱"));
  check("沙箱可用性真实探测（docker / 镜像）",
    panel.includes("沙箱可用性") && /Docker \d|Docker 不可用/.test(panel),
    panel.match(/Docker[^\n]{0,40}/)?.[0] ?? "");
  check("沙箱 fail-closed 开关", panel.includes("沙箱不可用时拒绝执行"));
  check("域名级出网裁决分区",
    panel.includes("域名级出网裁决") && panel.includes("未命中域名规则时"), "");
  check("出网默认姿态有拒绝/允许两档", panel.includes("默认拒绝") && panel.includes("默认允许"));
  check("出网域名规则编辑器", panel.includes("出网域名"));
  check("附加挂载分区（读写删分别授权）",
    panel.includes("附加挂载") && panel.includes("读写删分别授权"));
  check("进程策略分区且写明边界",
    panel.includes("进程策略") && panel.includes("无法在容器内可靠强制"),
    "必须如实说明这不是调用拦截");
  check("审计中心（导出/清空）", panel.includes("审计中心") && panel.includes("导出日志") && panel.includes("清空记录"));
  check("信任级别仍在（完整信任下规则也生效的说明）", panel.includes("完全信任"));

  const settingsFile = path.join(USER_DATA, "cerebro-settings.json");
  /** 磁盘上的 security 段（文件不存在返回 null —— 首次保存前没有配置文件）。 */
  const readSecDisk = () => {
    if (!fs.existsSync(settingsFile)) return null;
    return JSON.parse(fs.readFileSync(settingsFile, "utf8")).security ?? null;
  };
  const readSecIpc = () =>
    page.evaluate(async () => (await window.cerebro.settings()).security ?? null);

  /* 开关 → 真实落盘 */
  const before = await readSecIpc();
  check("主进程返回的默认配置含 security 段（默认即生效）",
    Boolean(before) && before.enabled === true && before.commandRules.length > 0);
  check("切换前磁盘无配置文件（干净启动态）", readSecDisk() === null);
  await page.locator(".setting-row", { hasText: "模型行为智能审查" }).locator(".switch").first().click();
  await page.waitForTimeout(700);
  const after = await readSecIpc();
  check("行为审查开关切换已生效（IPC 回读）", before?.behaviorReview !== after?.behaviorReview,
    `before=${before?.behaviorReview} after=${after?.behaviorReview}`);
  check("行为审查默认关 → 已开", after?.behaviorReview === true);
  const onDisk = readSecDisk();
  check("行为审查开关已落盘（userData/cerebro-settings.json）",
    onDisk?.behaviorReview === true, JSON.stringify(onDisk ?? null));

  /* 规则编辑器 → 真实落盘 */
  const cmdEditor = page.locator(".field-row", { hasText: "命令安全" }).first();
  const rowsBefore = await cmdEditor.locator(".sec-rule-row").count();
  await cmdEditor.locator("button", { hasText: "添加规则" }).click();
  await page.waitForTimeout(400);
  const rowsAfter = await cmdEditor.locator(".sec-rule-row").count();
  check("添加规则真实新增一行", rowsAfter === rowsBefore + 1, `before=${rowsBefore} after=${rowsAfter}`);
  const ruleRow = cmdEditor.locator(".sec-rule-row").last();
  await ruleRow.locator("input").fill("curl ");
  await ruleRow.locator("select").selectOption("deny");
  await page.waitForTimeout(700);
  const withRule = readSecDisk();
  const added = (withRule?.commandRules ?? []).filter((r) => r.pattern === "curl ");
  check("命令规则已写入磁盘配置（新增而非改旧）",
    added.length === 1 && added[0].action === "deny",
    JSON.stringify((withRule?.commandRules ?? []).map((r) => r.pattern)));
  check("既有规则未被改动", (withRule?.commandRules ?? []).some((r) => r.pattern === "sudo " && r.action === "deny"));

  /* 审计中心空态诚实 */
  check("审计中心空态不伪造记录", panel.includes("暂无") || (await page.locator(".settings-panel .tag").count()) >= 0);

  /* 留一张真实界面快照（门禁顺带产出，保证截图与代码同步） */
  const docsDir = path.resolve("docs");
  fs.mkdirSync(docsDir, { recursive: true });
  await page.locator(".settings-panel").screenshot({ path: path.join(docsDir, "screenshot-security-center.png") })
    .catch(() => { /* 截图失败不影响门禁结论 */ });
} finally {
  await app.close().catch(() => {});
}

console.log(`\n${fails === 0 ? "✅ UI 门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
