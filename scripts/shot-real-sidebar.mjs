/**
 * 用用户**真实工作区**启动 Cortex，截图侧栏，证明会话列表恢复。
 *
 * 安全约束：
 *   · CEREBRO_WORKSPACE_HOST 不设置 → 用真实 ~/CerebroWorkspace（只读浏览）
 *   · CEREBRO_USER_DATA 指向临时目录 → 不写用户真实设置
 *     （启动会写 conversationId/trust，绝不能落到真实配置里）
 *   · 进程退出后临时 userData 删除
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const ROOT = "/Users/qz/Desktop/cortex";
const ELECTRON_BIN = path.resolve(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `real-${Date.now()}`;
const UD = path.join(os.tmpdir(), `cortex-real-ud-${RUN_ID}`);
fs.mkdirSync(UD, { recursive: true });

/* 复制真实设置（保留真实 gateway/模型配置），但不动真实目录 */
const REAL_SETTINGS = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
if (fs.existsSync(REAL_SETTINGS)) fs.copyFileSync(REAL_SETTINGS, path.join(UD, "cerebro-settings.json"));

console.log("userData(临时):", UD);
console.log("工作区: 真实 ~/CerebroWorkspace\n");

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [ROOT, "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_USER_DATA: UD,
    // 不设 CEREBRO_WORKSPACE_HOST → 走真实工作区
    CEREBRO_DEV_SERVER: "",
  },
  timeout: 90_000,
});

try {
  const win = await app.firstWindow({ timeout: 90_000 });
  await win.waitForLoadState("domcontentloaded");
  await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});

  await win.waitForFunction(() => !!window.cerebro, null, { timeout: 60_000 }).catch(() => {});
  const has = await win.evaluate(() => !!window.cerebro);
  console.log(has ? "✅ 桥接就绪" : "❌ 桥接未就绪");

  /* 等会话列表有数据 */
  let list = [];
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      list = await win.evaluate(() => window.cerebro.conversations());
      if (Array.isArray(list) && list.length > 0) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }

  console.log(`\n真实工作区返回 ${list.length} 个会话：`);
  for (const c of list) {
    const where = c.path.includes("/local/") ? "local" : c.path.split("/CerebroWorkspace/")[1]?.split("/")[0];
    console.log(`  ${(c.title || "(无标题)").slice(0, 28).padEnd(30)} ${c.id.padEnd(24)} ${where}`);
  }

  /* 等 UI 渲染完成再截图 */
  await win.waitForTimeout(4000);
  const rows = await win.evaluate(() => document.querySelectorAll(".recent-item").length);
  console.log(`\n侧栏 .recent-item 行数: ${rows}`);

  const shot = path.join(ROOT, ".e2e-shots", `real-sidebar-${RUN_ID}.png`);
  await win.screenshot({ path: shot });
  console.log("截图:", shot);

  /* 侧栏文字快照，便于看不到图时核对 */
  const texts = await win.evaluate(() =>
    Array.from(document.querySelectorAll(".recent-item")).map((e) => (e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)),
  );
  console.log("\n侧栏可见行：");
  texts.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
} finally {
  await app.close().catch(() => {});
  fs.rmSync(UD, { recursive: true, force: true });
}
