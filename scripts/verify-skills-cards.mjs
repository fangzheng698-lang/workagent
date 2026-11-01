/**
 * 技能卡片 + 连接器归位走查（独立脚本，不与专家链路耦合时序）。
 * 验证：技能 tab = 卡片网格；连接器（MCP）面板只在工具 tab。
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
const RUN_ID = `skills-ui-${Date.now()}`;
const E2E_USER_DATA = path.join(os.tmpdir(), `cerebro-e2e-${RUN_ID}`);
const E2E_WORKSPACE = path.join(os.tmpdir(), `cerebro-e2e-ws-${RUN_ID}`);
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--disable-software-rasterizer",
         "--disable-dev-shm-usage", "--no-sandbox"],
  env: { ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov", CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: E2E_USER_DATA, CEREBRO_WORKSPACE_HOST: E2E_WORKSPACE },
  timeout: 120000,
});
const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(4000);

try {
  const nav = await win.evaluate(() => [...document.querySelectorAll(".nav-item")].map((b) => b.getAttribute("data-nav")));
  console.log("  [nav]", JSON.stringify(nav));
  await win.locator('.nav-item[data-nav="experts"]').click();
  await win.waitForSelector('[data-page="experts"]', { timeout: 15000 });
  check("导航进入专家·工具·技能页", true);

  /* 技能 tab：卡片网格，无 MCP 面板 */
  await win.locator(".experts-tab", { hasText: "技能" }).first().click();
  await win.waitForTimeout(800);
  const skills = await win.evaluate(() => ({
    cards: document.querySelectorAll(".skill-card").length,
    icons: document.querySelectorAll(".skill-card-icon").length,
    grid: !!document.querySelector(".skill-grid"),
    oldList: document.querySelectorAll(".skill-item").length,
    hasMcp: (document.querySelector('[data-page="experts"]')?.innerHTML ?? "").includes("连接器（MCP）"),
  }));
  check("技能页渲染为卡片网格", skills.grid && skills.cards > 0 && skills.oldList === 0, JSON.stringify(skills));
  check("每张卡有彩色图标块", skills.icons === skills.cards, `${skills.icons}/${skills.cards}`);
  const mcpCtx = await win.evaluate(() => {
    const page = document.querySelector('[data-page="experts"]');
    const html = page?.innerHTML ?? "";
    const i = html.indexOf("连接器（MCP）");
    return { has: i >= 0, around: i >= 0 ? html.slice(Math.max(0, i - 200), i + 80).replace(/\s+/g, " ") : "" };
  });
  console.log("  [mcpCtx]", JSON.stringify(mcpCtx).slice(0, 400));
  check("技能 tab 不再含连接器面板", mcpCtx.has === false, String(mcpCtx.has));

  /* 工具 tab：有连接器面板 */
  await win.locator(".experts-tab", { hasText: "工具" }).first().click();
  await win.waitForTimeout(800);
  const tools = await win.evaluate(() => ({
    hasMcp: document.body.innerHTML.includes("连接器（MCP）"),
    mcpEmpty: document.body.innerHTML.includes("没有 MCP 服务器"),
    toolGrid: document.querySelectorAll(".tool-grid, .tool-subgroup").length,
  }));
  check("工具 tab 含连接器（MCP）面板", tools.hasMcp === true, JSON.stringify(tools));

  await win.screenshot({ path: path.resolve(".shot", "skills-cards.png") });
  console.log("📸 截图: .shot/skills-cards.png");
} finally {
  await app.close().catch(() => {});
  fs.rmSync(E2E_USER_DATA, { recursive: true, force: true });
  fs.rmSync(E2E_WORKSPACE, { recursive: true, force: true });
}
console.log(`\n${fails === 0 ? "✅ 技能卡片走查全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
