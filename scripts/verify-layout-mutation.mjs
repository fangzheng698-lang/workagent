/**
 * 变异验证：确认「布局门禁」不是空断言。
 *
 * 做法：在**真实窗口**里动态注入 `.sidebar-spacer { flex: 1 }`
 * （即修复前的错误实现），再量一次同样的一组指标。
 * 如果门禁的核心断言（列表下方死白 < 一行高）抓不到这次变异，
 * 说明它是个假门禁 —— 那比没有门禁更糟。
 *
 * 为什么要动态注入而不是改文件重编：vite 构建一轮 ~65s，
 * 而这里要验证的只是 CSS 生效后的布局后果，注入等价且快得多。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `mut-${Date.now()}`;
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(6000);

const measure = () => page.evaluate(() => {
  const scroll = document.querySelector(".recent-scroll");
  const profile = document.querySelector(".profile");
  const rowH = scroll.querySelector(".recent-item")?.getBoundingClientRect().height || 38;
  return {
    rowH: Math.round(rowH),
    gap: Math.round(profile.getBoundingClientRect().top - scroll.getBoundingClientRect().bottom),
    visibleItems: Math.floor(scroll.clientHeight / rowH),
  };
});

const baseline = await measure();

// ── 注入变异：恢复修复前的错误实现（两个 flex:1 平分） ──
await page.addStyleTag({ content: `.sidebar-spacer { flex: 1 1 0%; }` });
await page.waitForTimeout(300);
const mutated = await measure();

const passes = (m) => m.gap < m.rowH;

console.log(JSON.stringify({ baseline, mutated }, null, 2));
console.log("");
console.log(`${passes(baseline) ? "✅" : "❌"} 修复态：门禁应通过（gap=${baseline.gap} < rowH=${baseline.rowH}）`);
console.log(`${!passes(mutated) ? "✅" : "❌"} 变异态：门禁应失败（gap=${mutated.gap} vs rowH=${mutated.rowH}）`);
console.log(`${mutated.gap > baseline.gap ? "✅" : "❌"} 变异确实恶化了布局（${baseline.gap} → ${mutated.gap}）`);

const ok = passes(baseline) && !passes(mutated) && mutated.gap > baseline.gap;
await app.close();
console.log(ok ? "\n变异验证通过：门禁能抓到回归" : "\n变异验证失败：门禁是空断言");
process.exit(ok ? 0 : 1);
