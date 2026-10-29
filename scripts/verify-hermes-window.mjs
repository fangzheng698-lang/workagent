/**
 * 窗口实测：写满后再问一次，以及技能自动安装。
 *
 * 不碰用户正在开的聆析。另起隔离窗口和临时工作区。
 * 再问一次用桩网关，避免真模型输出不稳定。
 * 自动安装走窗口里的真实安装器，断言磁盘文件。
 *
 * 为什么不能只把通用 MEMORY.md 写满：
 * 默认编码智能体的写入落点是 memory/domains/coding.md。
 * 萃取读的又是注入后的记忆，默认预算 24KB，会把更长的原文裁掉。
 * 所以这里写的是编码域文件，体积停在 16KB 容量门下方一点点。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import * as http from "node:http";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

const fails = [];
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails.push(label);
};

const RUN_ID = `hermes-${Date.now()}`;
const E2E_USER_DATA = path.join(os.tmpdir(), `cerebro-e2e-${RUN_ID}`);
const E2E_WORKSPACE = path.join(os.tmpdir(), `cerebro-e2e-ws-${RUN_ID}`);
const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const targetBytes = 16 * 1024 + 48;
const facts = [];
let n = 0;
let injected = "【coding 域】";
while (Buffer.byteLength(injected, "utf8") <= targetBytes) {
  const fact = `编码事实${String(n).padStart(4, "0")}甲`;
  const next = `${injected}\n- ${fact}`;
  if (Buffer.byteLength(next, "utf8") > targetBytes && facts.length > 0) break;
  facts.push(fact);
  injected = next;
  n += 1;
}
const body = ["# 编码记忆", ...facts.map((fact) => `- ${fact}`)].join("\n");
let calls = 0;
const seen = [];
let roomTargets = [];

const stub = http.createServer((req, res) => {
  calls += 1;
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    seen.push(text.includes("记忆已满"));
    const room = roomTargets.map((item) => `DELETE semantic: ${item}`).join("\n");
    const content = text.includes("记忆已满")
      ? `${room}\nADD semantic: 趁再问塞进来的新事实`
      : "ADD semantic: 新事实必须留下完整\nADD semantic: 这条超长陪跑只为证明拒绝仍在生效".repeat(30);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const port = stub.address().port;

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: E2E_USER_DATA,
    CEREBRO_WORKSPACE_HOST: E2E_WORKSPACE,
    CEREBRO_EXTRACT_GATEWAY_URL: `http://127.0.0.1:${port}`,
    CEREBRO_EXTRACT_GATEWAY_MODEL: "stub-extract",
  },
  timeout: 120000,
});

let passed = false;
try {
  const win = await app.firstWindow({ timeout: 60000 });
  await win.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
  const started = await win.evaluate(() => window.cerebro.start({
    tenantId: "tenant-east-gov",
    conversationId: "hermes-window",
    trust: "partial",
  }));
  check("窗口运行时启动", started?.ok === true, started?.error || started?.workspace);
  if (!started?.ok) throw new Error(started?.error || "runtime start failed");

  const info = await win.evaluate(() => window.cerebro.memory());
  check("写入落点是编码域", String(info?.path || "").includes(`${path.sep}domains${path.sep}coding.md`), info?.path || "");
  const saved = await win.evaluate((content) => window.cerebro.memorySave({
    content,
    enabled: true,
  }), body);
  check("编码域记忆已压到容量边界", saved?.ok === true, `${saved?.error || saved?.path || ""} ${Buffer.byteLength(body, "utf8")}B`);
  const injection = await win.evaluate(() => window.cerebro.memoryInjection());
  roomTargets = String(injection || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*-\s+/, "").trim())
    .filter((line) => line.startsWith("编码事实"))
    .slice(0, 3);
  check("注入记忆已越过写入上限", Buffer.byteLength(String(injection || ""), "utf8") > 16 * 1024 && roomTargets.length === 3, `${Buffer.byteLength(String(injection || ""), "utf8")}B`);

  const extracted = await win.evaluate(() => window.cerebro.memoryExtract({
    turnText: "记一条：新事实必须留下完整",
  }));
  const mem = saved?.path && fs.existsSync(saved.path) ? fs.readFileSync(saved.path, "utf8") : "";
  check("写满后再问了一次", calls >= 2 && seen.includes(true), `网关 ${calls} 次，含容量提示 ${seen.filter(Boolean).length} 次`);
  check("腾位后的新事实落盘", mem.includes("新事实必须留下完整"));
  check("再问时夹带的新事实没落盘", !mem.includes("趁再问塞进来的新事实"));
  check("仍放不下的条目被拒绝而不是静默跳过", (extracted?.skipped ?? 0) > 0, JSON.stringify(extracted));

  const installed = await win.evaluate(() => window.cerebro.installSkill({
    source: "generated",
    name: "proc-window",
    markdown: [
      "---",
      "name: proc-window",
      "description: 窗口实测自动安装",
      "---",
      "",
      "# proc-window",
      "",
      "## 触发条件",
      "窗口实测",
      "",
      "## 执行步骤",
      "1. 读取配置",
      "2. 执行部署",
      "",
    ].join("\n"),
    confirmed: true,
  }));
  check("自动安装经过审查并返回文件", installed?.ok === true && Boolean(installed.file), installed?.error || installed?.file);
  check("技能文件真实存在", Boolean(installed?.file) && fs.existsSync(installed.file));
  if (installed?.file && fs.existsSync(installed.file)) {
    const skill = fs.readFileSync(installed.file, "utf8");
    check("安装文件含步骤", skill.includes("读取配置") && skill.includes("执行部署"));
  }
  passed = fails.length === 0;
} finally {
  stub.close();
  await app.close().catch(() => {});
  cleanupOwnedDirs({ userData: E2E_USER_DATA, workspace: E2E_WORKSPACE, passed, runId: RUN_ID });
}

if (!passed) process.exit(1);
