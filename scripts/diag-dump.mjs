/** 开 CEREBRO_DUMP_REQUEST=1 跑一次，把 Electron 里真实请求体落盘 */
import { _electron as electron } from "playwright";
import * as path from "node:path";

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";

const app = await electron.launch({ executablePath: bin, args: [path.resolve("."), "--enable-logging"], env, timeout: 90000 });
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1000);
await win.evaluate(() => window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "dump", trust: "partial" }));
await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
await win.waitForTimeout(15000);
await app.close();
console.log("done");
process.exit(0);
