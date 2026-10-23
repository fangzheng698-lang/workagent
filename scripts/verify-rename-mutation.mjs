/**
 * 变异验证：迁移判据若退回"新目录非空就跳过"，门禁必须转红。
 * 手法：把编译产物里的判据改成本地临时副本无法做到（tsc 产物），
 * 所以直接在**隔离目录**里预置一个非空但无 cerebro-settings.json 的新目录，
 * 模拟 Electron 已写入缓存的状态，看迁移是否仍能生效。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-mut-"));
const ud = path.join(root, "ud");
const oldDir = path.join(root, "cerebro-desktop");
fs.mkdirSync(oldDir, { recursive: true });
fs.mkdirSync(ud, { recursive: true });

const sentinel = `mut-${Date.now()}`;
fs.writeFileSync(path.join(oldDir, "cerebro-settings.json"), JSON.stringify({ tenantId: sentinel }));
// ★ 关键：新目录**非空**（模拟 Electron 已写缓存），但没有 cerebro-settings.json
fs.writeFileSync(path.join(ud, "DevToolsActivePort"), "12345\n");

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), `--user-data-dir=${ud}`, "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: { ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "t", CEREBRO_CONVERSATION_ID: `m-${Date.now()}`,
    CEREBRO_WORKSPACE_HOST: path.join(root, "ws") },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(7000);
await app.close();

let got = null;
try { got = JSON.parse(fs.readFileSync(path.join(ud, "cerebro-settings.json"), "utf-8")).tenantId; } catch {}
const ok = got === sentinel;
console.log(`新目录已有缓存文件、缺 cerebro-settings.json（模拟真实升级场景）`);
console.log(`${ok ? "✅" : "❌"} 迁移仍然生效：期望 ${sentinel}，实际 ${got}`);
console.log(ok ? "\n变异验证通过：判据不依赖目录是否为空" : "\n变异验证失败：判据仍在看目录是否为空");
try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
process.exit(ok ? 0 : 1);
