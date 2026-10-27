/**
 * 右侧文件目录和本机网页预览的真窗口门禁。
 *
 * 不看模型回答质量。模型由本地桩固定回复，证据是窗口本身：
 *   · 会话目录里的真实文件出现在右侧
 *   · 点文件能看到内容
 *   · 工具结果里的本机地址自动打开预览
 *   · 外网地址不打开
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const preview = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><title>side-preview</title><h1>SIDE-PREVIEW-OK</h1>");
});
await new Promise((resolve) => preview.listen(0, "127.0.0.1", resolve));
const previewPort = preview.address().port;
const previewUrl = `http://127.0.0.1:${previewPort}/`;

let stubCalls = 0;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    stubCalls += 1;
    const wantsTool = stubCalls === 1 && body.includes("WRITE-AND-PREVIEW");
    const delta = wantsTool
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "call_side",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({
                path: "web/index.html",
                content: "<h1>SIDE-FILE</h1>\n",
              }),
            },
          }],
        }
      : { role: "assistant", content: `页面在 ${previewUrl}` };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: wantsTool ? "tool_calls" : "stop" }],
    })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `side-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);
fs.mkdirSync(workspace, { recursive: true });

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
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: workspace,
    CEREBRO_LLM_BASE_URL: `http://127.0.0.1:${stub.address().port}/v1`,
    CEREBRO_LLM_API_KEY: "mock-key",
  },
  timeout: 120000,
});

const shots = path.resolve(".shot");
fs.mkdirSync(shots, { recursive: true });

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  await page.evaluate(() => window.cerebro.setTrust("full"));
  const sessionDir = await page.evaluate(async () => (await window.cerebro.snapshot())?.workspace ?? "");
  fs.mkdirSync(path.join(sessionDir, "web"), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "web", "old.html"), "<h1>OLD</h1>\n");
  console.log("session-dir", sessionDir);
  console.log("tree-debug", JSON.stringify(await page.evaluate(async () => window.cerebro.filetree())));
  await page.locator(".inspector-tabs").getByRole("button", { name: "对话信息" }).click();
  await page.getByRole("button", { name: "刷新目录" }).click();
  const fileVisible = await page.locator(".inspector-section", { hasText: "本次对话产出" }).locator(".sf-row", { hasText: "old.html" })
    .waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
  if (!fileVisible) {
    console.log("file-debug", JSON.stringify(await page.evaluate(() => ({
      tabs: document.querySelector(".inspector-tabs")?.textContent ?? "",
      files: document.querySelector(".session-files")?.innerText ?? "",
      workspace: document.querySelector(".sf-root")?.textContent ?? "",
    }))));
  }
  check("右侧能看到会话目录里的文件", fileVisible);
  if (!fileVisible) throw new Error("file list missing");
  await page.locator(".inspector-section", { hasText: "本次对话产出" }).locator(".sf-row", { hasText: "old.html" }).click();
  await page.locator(".sf-preview", { hasText: "OLD" }).waitFor({ timeout: 8000 });
  const where = await page.locator(".sf-where code").innerText();
  check("点文件能看到内容", true);
  check("能看到文件最终所在路径", where === path.join(sessionDir, "web", "old.html"), where);
  await page.screenshot({ path: path.join(shots, "side-files.png") });

  await page.locator("textarea").last().fill("WRITE-AND-PREVIEW");
  await page.locator("textarea").last().press("Enter");
  const previewVisible = await page.locator(".inspector-tabs").getByRole("button", { name: "预览" })
    .waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  if (!previewVisible) {
    console.log("preview-debug", JSON.stringify({
      calls: stubCalls,
      text: await page.locator("body").innerText(),
    }));
  }
  check("本机地址自动打开右侧预览", previewVisible);
  if (!previewVisible) throw new Error("preview missing");
  await page.frameLocator(".lp-frame").getByText("SIDE-PREVIEW-OK").waitFor({ timeout: 8000 });
  check("本机地址自动打开右侧预览", true);
  await page.screenshot({ path: path.join(shots, "side-preview.png") });

  await page.locator(".inspector-tabs").getByRole("button", { name: "对话信息" }).click();
  const output = page.locator(".inspector-section", { hasText: "本次对话产出" });
  await output.locator(".sf-row", { hasText: "index.html" }).waitFor({ timeout: 15000 });
  check("任务写出的文件出现在目录里", true);
  const marked = await output.locator(".sf-row.touched", { hasText: "index.html" }).count();
  check("本轮改过的路径有标记", marked === 1, `count=${marked}`);

  const address = await page.locator(".lp-bar b").innerText().catch(() => "");
  await page.locator("textarea").last().fill("外网地址 https://example.com/ 不应打开");
  await page.locator("textarea").last().press("Enter");
  await page.waitForTimeout(1200);
  const addressAfter = await page.locator(".lp-bar b").innerText().catch(() => "");
  check("外网地址没有替换本机预览", addressAfter === address, `${address} -> ${addressAfter}`);
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => preview.close(resolve));
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
  console.log(`截图：${path.join(shots, "side-files.png")}`);
  console.log(`截图：${path.join(shots, "side-preview.png")}`);
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n右侧文件和预览通过");
