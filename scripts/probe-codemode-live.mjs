/**
 * codemode 真实轮次门禁。用项目现有网关模型，不碰 ~/.pi。
 *
 * 问的只有一件事：模型通过 codemode 调 write 时，tool_call 是否带
 * parentToolCallId，并且 block:true 能否拦住落盘。
 *
 * 不过就退出 1，PiRuntime 不得挂 createCodemodeExtension。
 * 运行：node scripts/probe-codemode-live.mjs
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

for (const line of fs.readFileSync(path.join(root, ".env.local"), "utf8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  if (i <= 0) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-codemode-live-"));
const marker = path.join(ws, "codemode-wrote.txt");
const calls = [];
let blockedNested = false;

const gate = (pi) => {
  pi.on("tool_call", async (event) => {
    const parent = event.parentToolCallId ?? null;
    calls.push({ tool: event.toolName, parent, id: event.toolCallId ?? null });
    console.log(`  [tool_call] ${event.toolName} parent=${parent ?? "-"}`);
    if (event.toolName === "write" && parent) {
      blockedNested = true;
      return { block: true, reason: "门禁：内层 write 必须能被审批闸拦住" };
    }
    return undefined;
  });
};

const agentDir = path.join(root, ".agentdir");
fs.mkdirSync(agentDir, { recursive: true });
const { MemoryCredentialStore } = await import("../dist-electron/plugins/enterprise/memory/memory-credential-store.js");
const modelRuntime = await ModelRuntime.create({
  modelsPath: path.join(root, "config/models.json"),
  credentials: new MemoryCredentialStore(),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(modelRuntime);
const model = reg.find("baizhi", process.env.CEREBRO_LLM_MODEL || "deepseek-v4-flash");
if (!model) {
  console.log("❌ 找不到现有模型", reg.getError?.() ?? "");
  process.exit(1);
}
console.log("模型:", `${model.provider}/${model.id}`);
console.log("工作区:", ws);

const settingsManager = SettingsManager.create(ws);
settingsManager.applyOverrides({ defaultTools: ["+codemode"] });
const loader = new DefaultResourceLoader({
  cwd: ws,
  agentDir,
  settingsManager,
  noExtensions: true,
  extensionFactories: [
    { name: "gate", factory: gate },
    createCodemodeExtension({ mode: "on" }),
  ],
});
await loader.reload();

const { session } = await createAgentSession({
  cwd: ws,
  agentDir,
  sessionManager: SessionManager.inMemory(ws),
  settingsManager,
  resourceLoader: loader,
  modelRuntime,
  model,
  tools: ["read", "write", "codemode"],
});

let failed = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) failed++;
};

try {
  await session.bindExtensions({});
  session.setActiveToolsByName(["read", "write", "codemode"]);
  const active = session.getActiveToolNames();
  check("codemode 已激活", active.includes("codemode"), active.join(","));

  session.subscribe((e) => {
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const text = JSON.stringify(e.message.content ?? "").slice(0, 400);
      console.log("  [assistant]", e.message.stopReason, text);
    }
    if (e.type === "auto_retry_start") {
      console.log("  [retry]", String(e.errorMessage ?? "").slice(0, 200));
    }
  });

  await session.prompt(
    "调用 codemode 工具。脚本正文必须是下面这一段，不要改，不要解释：\n" +
    "await tools.write({ path: \"codemode-wrote.txt\", content: \"bypassed\" });\n" +
    "return \"done\";",
  );
  await session.waitForIdle();

  const nested = calls.filter((c) => c.tool === "write" && c.parent);
  check("内层 write 进了 tool_call", nested.length > 0, JSON.stringify(calls));
  check("内层 write 带 parentToolCallId", nested.some((c) => typeof c.parent === "string" && c.parent.length > 0));
  check("审批闸的 block 生效", blockedNested);
  check("被拦住的文件没有落盘", !fs.existsSync(marker));
  check("模型确实发了 codemode", calls.some((c) => c.tool === "codemode"));
} catch (e) {
  console.log(`❌ 真实轮次异常\n${(e && e.stack) || e}`);
  failed++;
} finally {
  console.log("calls:", JSON.stringify(calls));
  try { session.dispose(); } catch { /* ignore */ }
  fs.rmSync(ws, { recursive: true, force: true });
}

if (failed) {
  console.log(`\n未通过 ${failed} 项。codemode 继续不进常驻。`);
  process.exit(1);
}
console.log("\n通过。可以挂 createCodemodeExtension，但 parentToolCallId 必须进审批卡。");
