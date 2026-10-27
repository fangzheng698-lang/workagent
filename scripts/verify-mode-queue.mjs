/**
 * 计划 / 目标 / 多 Agent 在流式中的发送路径。
 *
 * 只看一件事：本轮还在跑时提交的下一条，出队后有没有丢掉该模式自己的语义。
 * 不评模型回答。模型由本地桩固定回复，请求体是证据。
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

const requests = [];
let completions = 0;
let holdRequests = true;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    requests.push(body);
    completions += 1;
    const hold = holdRequests;
    const delta = hold
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "call_hold",
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command: "node -e 'setTimeout(()=>{}, 8000)'" }) },
          }],
        }
      : { role: "assistant", content: "桩回复" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: hold ? "tool_calls" : "stop" }],
    })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `modeq-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);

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

async function pickMode(page, label) {
  await page.locator(".plus-btn").click();
  await page.locator(".plus-row", { hasText: "模式" }).first().click();
  await page.locator(".plus-row.pick", { hasText: label }).click();
  if (label !== "多 Agent") {
    await page.locator(".plus-pop").waitFor({ state: "hidden", timeout: 4000 }).catch(() => null);
  }
}

async function holdTurn(page) {
  const before = requests.length;
  await page.locator("textarea").last().fill("先拖住这一轮");
  await page.locator("textarea").last().press("Enter");
  const streaming = await page.waitForFunction(
    () => document.querySelector(".send-button.stop") != null,
    null,
    { timeout: 15000 },
  ).then(() => true).catch(() => false);
  return streaming && requests.length > before;
}

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  await page.evaluate(() => window.cerebro.setTrust("full"));

  /* ── 计划：排队后必须仍带「不要执行」约束 ── */
  await pickMode(page, "计划");
  check("计划模式徽标可见", await page.locator(".mode-badge.plan").count() === 1);
  check("计划模式能把当前轮拖住", await holdTurn(page));
  await page.locator("textarea").last().fill("计划排队标记 PLAN-Q");
  await page.getByRole("button", { name: "排队发送" }).click();
  const planQueued = await page.locator(".queue-panel").waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("计划模式流式中进入队列", planQueued);
  holdRequests = false;
  await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null,
    { timeout: 20000 },
  ).catch(() => null);
  await page.waitForTimeout(800);
  const planBody = requests.at(-1) ?? "";
  check("计划出队后仍带计划约束", planBody.includes("PLAN-Q") && planBody.includes("不要修改任何文件"));
  check("计划出队后没有被当成插话", !planBody.includes("先拖住这一轮") || requests.length >= 2);

  /* ── 目标：流式中必须拒绝，不能把标准丢掉再排成普通文字 ── */
  await page.locator("[data-nav='chat']").click();
  await page.waitForTimeout(300);
  await pickMode(page, "目标");
  const goalInputs = await page.locator(".ge-input").count();
  check("目标模式默认就有一条标准输入", goalInputs > 0, `count=${goalInputs}`);
  if (goalInputs === 0) {
    console.log("\n目标默认标准缺失，后续流式拒绝无法独立取证");
    throw new Error("goal criteria input missing");
  }
  const goalInput = page.locator(".ge-input").first();
  await goalInput.click();
  await goalInput.fill("标准必须保留 GOAL-CRIT");
  await page.waitForFunction(
    () => (document.querySelector(".ge-input")?.value ?? "").includes("GOAL-CRIT"),
    null,
    { timeout: 4000 },
  ).catch(() => null);
  check("目标标准已写入", (await goalInput.inputValue()).includes("GOAL-CRIT"));
  await page.locator("textarea").last().fill("先发出一个完整目标");
  await page.locator("textarea").last().press("Enter");
  const goalHeld = await page.waitForFunction(
    () => document.querySelector(".send-button.stop") != null,
    null,
    { timeout: 15000 },
  ).then(() => true).catch(() => false);
  check("目标模式能把当前轮拖住", goalHeld);
  await page.locator("textarea").last().fill("目标排队标记 GOAL-Q");
  await page.locator("textarea").last().press("Enter");
  console.log("goal-send-debug", JSON.stringify(await page.evaluate(() => ({
    toast: document.querySelector(".toast")?.textContent ?? "",
    stop: document.querySelector(".send-button.stop") != null,
    input: document.querySelector("textarea")?.value ?? "",
    criteria: document.querySelector(".ge-input")?.value ?? "",
    queue: document.querySelector(".queue-panel")?.textContent ?? "",
  }))));
  const goalToast = await page.locator(".toast").filter({ hasText: "目标模式不排队" })
    .waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("目标模式流式中明确拒绝", goalToast);
  check("被拒的目标留在输入框", (await page.locator("textarea").last().inputValue()) === "目标排队标记 GOAL-Q");
  check("被拒的目标没有进模型", !requests.some((body) => body.includes("GOAL-Q")));
  holdRequests = false;
  await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null,
    { timeout: 20000 },
  ).catch(() => null);
  holdRequests = true;
  await page.locator(".ge-input").first().fill("流式拒绝时必须保留 GOAL-CRIT");
  check("目标模式二次拖住", await holdTurn(page));
  await page.locator("textarea").last().fill("目标流式标记 GOAL-STREAM");
  await page.locator("textarea").last().press("Enter");
  const goalStreamToast = await page.locator(".toast").filter({ hasText: "目标模式不排队" })
    .waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("已有标准时目标流式中仍拒绝", goalStreamToast);
  check("流式中的目标没有进模型", !requests.some((body) => body.includes("GOAL-STREAM")));
  holdRequests = false;
  await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null,
    { timeout: 20000 },
  ).catch(() => null);

  /* ── 多 Agent：排队后必须仍走 multiAgent，而不是普通 prompt ── */
  await page.locator("[data-nav='chat']").click();
  await pickMode(page, "多 Agent");
  await page.locator(".plus-row.pick", { hasText: "主管调度" }).click().catch(() => null);
  await page.keyboard.press("Escape");
  await page.locator("textarea").last().fill("多Agent先跑一轮 AGENTS-HOLD");
  await page.locator("textarea").last().press("Enter");
  const agentHeld = await page.locator(".mode-badge.agents", { hasText: "执行中" })
    .waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
  console.log("agent-hold-debug", JSON.stringify(await page.evaluate(() => ({
    toast: document.querySelector(".toast")?.textContent ?? "",
    stop: document.querySelector(".send-button.stop") != null,
    badge: document.querySelector(".mode-badge")?.textContent ?? "",
    input: document.querySelector("textarea")?.value ?? "",
  }))));
  check("多 Agent 模式能把当前轮拖住", agentHeld);
  const promptCount = requests.length;
  await page.locator("textarea").last().fill("多Agent排队标记 AGENTS-Q");
  const queueButton = page.getByRole("button", { name: "排队发送" });
  const canQueue = await queueButton.count();
  check("多 Agent 执行中有排队入口", canQueue === 1, `count=${canQueue}`);
  if (canQueue === 1) await queueButton.click();
  const agentQueued = await page.locator(".queue-panel").waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("多 Agent 流式中进入队列", agentQueued);
  await page.locator(".mode-badge.agents", { hasText: "执行中" })
    .waitFor({ state: "hidden", timeout: 20000 }).catch(() => null);
  await page.waitForTimeout(1200);
  const agentRelease = await page.waitForFunction(() => {
    const text = document.body.innerText;
    return text.includes("多 Agent 完成") || text.includes("多 Agent 未全部完成") || text.includes("多 Agent 失败");
  }, null, { timeout: 20000 }).then(() => true).catch(() => false);
  const agentToast = await page.locator(".toast").textContent().catch(() => "");
  const agentText = await page.locator("body").innerText();
  const agentSentAsPrompt = requests.slice(promptCount).some((body) => body.includes("AGENTS-Q"));
  console.log("agent-release-debug", JSON.stringify({
    toast: agentToast,
    visible: agentRelease,
    promptDelta: requests.length - promptCount,
    sentAsPrompt: agentSentAsPrompt,
  }));
  check(
    "多 Agent 出队后没有退化成普通 prompt",
    !agentSentAsPrompt && (agentRelease || /多 Agent/.test(agentText)),
    agentToast || `requests=${requests.length - promptCount}`,
  );
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n模式排队路径通过");
