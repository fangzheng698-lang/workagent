/**
 * 真实窗口里，两次压缩开始只显示一条。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `compactdup-${Date.now()}`;
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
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
await page.waitForSelector(".composer textarea", { timeout: 30000 });
await page.fill(".composer textarea", "compact dedupe probe");
await page.locator(".send-button").click();
await page.waitForSelector(".conversation-page .conversation", { timeout: 30000 });

const send = async (payload) => {
  await app.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("pi:event", event);
  }, payload);
};

await send({ type: "compaction", phase: "start", reason: "manual" });
await send({ type: "compaction", phase: "start", reason: "manual" });
await page.waitForTimeout(300);
const running = await page.locator(".compaction-divider").count();
check("两次开始只显示一条", running === 1, `count=${running}`);

/* 旧包会留下两条进行中。结束必须把它们都收掉。 */
await send({ type: "compaction", phase: "start", reason: "manual" });

await send({ type: "compaction", phase: "end", reason: "manual", tokensBefore: 104493, tokensAfter: 27903 });
await page.waitForTimeout(200);
const after = await page.evaluate(() =>
  [...document.querySelectorAll(".compaction-divider")].map((el) => el.innerText.replace(/\s+/g, " ").trim()),
);
check("结束后仍只有一条，且不再写压缩中", after.length === 1 && /已压缩/.test(after[0]) && !/压缩中/.test(after[0]), JSON.stringify(after));

await app.close();
if (fails) process.exit(1);
console.log("\n压缩条真窗口门禁通过");
