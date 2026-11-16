/**
 * 右侧栏加号的真窗口门禁。
 *
 * 证据必须来自点出来的界面，不看源码：
 *   · 打开后只有对话信息和专家信息
 *   · 点 + 能看到文件、预览、浏览器、终端、变更
 *   · 没有页面时预览是灰的，文案是「还没有可预览的页面」
 *   · 点文件才出现标签，关掉后标签消失
 *   · 浏览器不再另开一条栏
 */
import { _electron as electron } from "playwright";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `panel-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${run}-ws`),
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.evaluate(() => sessionStorage.setItem("cortex:setup-skipped", "1"));
  await page.reload();
  await page.waitForFunction(() => document.body.innerText.includes("新建任务"), null, { timeout: 30000 });

  const opener = page.locator("button.inspector-toggle");
  await opener.waitFor({ timeout: 15000 });
  if (await page.locator(".inspector-tabs").count() === 0) await opener.click();
  await page.locator(".inspector-tabs").waitFor({ timeout: 8000 });

  const pinned = await page.locator(".inspector-tabs").innerText();
  check("常驻只有对话信息和专家信息", pinned.includes("对话信息") && pinned.includes("专家信息") && !pinned.includes("浏览器"));
  check("打开时没有文件标签", !pinned.includes("文件"));
  check("没有另开浏览器栏", await page.locator(".browser-aside").count() === 0);

  await page.getByRole("button", { name: "打开更多面板" }).click();
  const menu = page.locator(".panel-menu");
  await menu.waitFor({ timeout: 4000 });
  const menuText = await menu.innerText();
  for (const label of ["文件", "预览", "浏览器", "终端", "变更"]) {
    check(`加号里有${label}`, menuText.includes(label));
  }
  const previewItem = menu.getByRole("menuitem", { name: /预览/ });
  check("预览没有页面时是灰的", await previewItem.isDisabled());
  check("灰项写明还没有可预览的页面", (await previewItem.innerText()).includes("还没有可预览的页面"));

  await menu.getByRole("menuitem", { name: /^文件/ }).click();
  await page.locator(".panel-chip", { hasText: "文件" }).waitFor({ timeout: 4000 });
  check("点文件后才出现标签", true);
  check("文件页有选择入口", (await page.locator(".inspector").innerText()).includes("选择文件"));

  await page.getByRole("button", { name: "打开更多面板" }).click();
  await menu.getByRole("menuitem", { name: /^终端/ }).click();
  await page.locator(".panel-chip", { hasText: "终端" }).waitFor({ timeout: 4000 });
  const term = await page.locator(".panel-terminal").innerText();
  check("终端页出现在这一栏", term.length > 0);
  check("终端没有另开一栏", await page.locator(".browser-aside").count() === 0);
  await page.locator(".panel-chip", { hasText: "终端" }).locator("[aria-label='关闭终端']").click();

  await page.getByRole("button", { name: "打开更多面板" }).click();
  await menu.getByRole("menuitem", { name: /^变更/ }).click();
  await page.locator(".panel-chip", { hasText: "变更" }).waitFor({ timeout: 4000 });
  await page.waitForTimeout(1500);
  const changes = await page.locator(".changes-panel").innerText();
  console.log("changes-text", JSON.stringify(changes));
  check("变更页给出了结果或原因", !changes.includes("正在读取变更"));
  await page.locator(".panel-chip", { hasText: "变更" }).locator("[aria-label='关闭变更']").click();

  await page.locator(".panel-chip", { hasText: "文件" }).locator("[aria-label='关闭文件']").click();
  await page.waitForTimeout(200);
  check("关掉文件标签后不再占栏头", await page.locator(".panel-chip", { hasText: "文件" }).count() === 0);
  check("关掉后回到对话信息", (await page.locator(".inspector-tabs button.active").innerText()).includes("对话信息"));

  const expand = page.getByRole("button", { name: "最大化预览" });
  await expand.waitFor({ timeout: 4000 });
  await expand.click();
  await page.locator(".app-shell.inspector-expanded").waitFor({ timeout: 4000 });
  const expandedBox = await page.locator(".inspector").boundingBox();
  const windowBox = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  check("最大化后右侧栏铺满当前窗口", Boolean(expandedBox) && expandedBox.width >= windowBox.w - 8);
  check("最大化后左侧导航让开", await page.locator(".sidebar").isVisible() === false);
  check("最大化后对话区让开", await page.locator(".main-area").isVisible() === false);
  const restore = page.getByRole("button", { name: "还原预览" });
  await restore.click();
  await page.locator(".app-shell:not(.inspector-expanded)").waitFor({ timeout: 4000 });
  check("再点一次还原左侧导航", await page.locator(".sidebar").isVisible());
} catch (err) {
  console.log("❌ 窗口流程中断", err instanceof Error ? err.message : err);
  fails++;
} finally {
  await app.close();
}

if (fails) {
  console.log(`panel-tabs e2e failed: ${fails}`);
  process.exit(1);
}
console.log("panel-tabs e2e ok");
