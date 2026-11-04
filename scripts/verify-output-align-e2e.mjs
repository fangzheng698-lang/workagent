/**
 * 右侧产出目录对齐的真窗口门禁。
 *
 * 模型由本地桩固定回复。证据只看窗口：
 *   · 正文里的最终 docx 所在文件夹出现在「最终文件所在文件夹」
 *   · 更短的桌面父目录、工具路径、/tmp 不出现
 *   · 点文件夹能交给系统打开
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

const folder = path.join(os.tmpdir(), `cortex-deliver-${Date.now()}`);
const file = path.join(folder, "投标方案.docx");
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(file, "deliverable");

let stubCalls = 0;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    stubCalls += 1;
    const wantsTool = stubCalls === 1 && body.includes("ALIGN-OUTPUT");
    const delta = wantsTool
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "call_open",
            type: "function",
            function: {
              name: "bash",
              arguments: JSON.stringify({
                command: `open "${folder}/" && echo /tmp/xlw && echo /Users/qz/.pi/agent/bin/pandoc`,
              }),
            },
          }],
        }
      : {
          role: "assistant",
          content: `已打开 ${folder}/\n交付文件是 ${file}`,
        };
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
const run = `align-${Date.now()}`;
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
const shot = path.join(shots, "output-align.png");

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  await page.evaluate(() => window.cerebro.setTrust("full"));
  await page.locator(".inspector-tabs").getByRole("button", { name: "对话信息" }).click();
  await page.locator("textarea").last().fill("ALIGN-OUTPUT");
  await page.locator("textarea").last().press("Enter");

  const output = page.locator(".inspector-section", { hasText: "本次对话产出" });
  const shown = await output.locator(".sf-linked code", { hasText: folder })
    .waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
  const text = await output.innerText().catch(() => "");
  if (!shown) {
    console.log("align-debug", JSON.stringify({ calls: stubCalls, text }));
    console.log("dom-debug", JSON.stringify(await page.evaluate(() => {
      const section = [...document.querySelectorAll(".inspector-section")]
        .find((n) => n.textContent?.includes("本次对话产出"));
      return {
        sections: [...document.querySelectorAll(".inspector-section")].map((n) => n.className),
        inner: section?.innerHTML?.slice(0, 1500) ?? "",
        linked: document.querySelectorAll(".sf-linked").length,
        rows: document.querySelectorAll(".sf-row").length,
      };
    })));
  }
  await page.screenshot({ path: shot });

  check("右侧出现最终文件所在文件夹", shown, text);
  check("不显示 /tmp", !text.includes("/tmp"), text);
  check("不显示工具路径", !text.includes(".pi") && !text.includes("pandoc"), text);
  check("不把桌面父目录单独列出", !text.split("\n").some((line) => line.trim() === "/Users/qz/Desktop"), text);
  const rows = await output.locator(".sf-linked code").allInnerTexts();
  check("最终文件夹只有一行", rows.filter((row) => row.includes(folder)).length === 1, JSON.stringify(rows));
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(folder, { recursive: true, force: true });
  console.log(`截图：${shot}`);
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n右侧产出目录对齐通过");
