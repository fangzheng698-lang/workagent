/**
 * 验证：能否用项目本地 models.json + 环境变量 key 建出可用的 session。
 *
 * 要验证的四个点（任一不成立，整套方案就得换）：
 *   1. ModelRuntime 能读到项目本地 models.json（不碰 ~/.pi）
 *   2. provider 的 apiKey 能通过 $ENV 引用解析
 *   3. ModelRegistry.find() 能取到 Model 对象
 *   4. 真实发一次 prompt，能拿到模型回复
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAgentSession,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

// .env.local → process.env
const envFile = path.resolve(".env.local");
for (const line of fs.readFileSync(envFile, "utf-8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const modelsPath = path.resolve("config/models.json");

/**
 * 独立 agentDir：**不碰用户的 ~/.pi/agent**。
 * 原因：那份目录里的 auth.json.lock 是 mkdir 锁，多进程/异常退出会留下空目录，
 * 下一次启动直接 EEXIST 报错。Cerebro 用自己的目录，互不影响。
 */
const agentDir = path.resolve(".agentdir");
fs.mkdirSync(agentDir, { recursive: true });

console.log("=== ① 建 ModelRuntime ===");
// 内存 CredentialStore：绕开文件锁（SDK 的 mkdir 锁不释放）+ 不污染 ~/.pi
const { MemoryCredentialStore } = await import("../dist-electron/plugins/enterprise/memory/memory-credential-store.js");
const runtime = await ModelRuntime.create({
  modelsPath,
  credentials: new MemoryCredentialStore(),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(runtime);
console.log("provider ids:", reg.getRegisteredProviderIds().join(", ") || "(空)");
console.log("所有模型:", reg.getAll().map((m) => `${m.provider}/${m.id}`).join(", ") || "(空)");

console.log("\n=== ② 取 Model ===");
const model = reg.find("baizhi", "deepseek-v4-flash");
console.log("找到:", model ? `${model.provider}/${model.id} (${model.name})` : "未找到");
if (!model) {
  console.log("error:", reg.getError());
  process.exit(1);
}

console.log("\n=== ③ 凭据解析 ===");
const auth = await reg.getApiKeyAndHeaders(model);
console.log("auth.ok:", auth.ok, "| baseUrl:", auth.baseUrl, "| key 长度:", auth.apiKey?.length ?? 0);

console.log("\n=== ④ 建 session 并发 prompt ===");
const ws = path.join(os.tmpdir(), `cerebro-gw-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });

const { session } = await createAgentSession({
  cwd: ws,
  agentDir,
  sessionManager: SessionManager.inMemory(ws),
  modelRuntime: runtime,
  model,
});
console.log("session 建立，model:", session.model?.id);

const chunks = [];
const seen = new Map();
const unsub = session.subscribe((e) => {
  seen.set(e.type, (seen.get(e.type) ?? 0) + 1);
  if (e.type === "message_update") {
    const d = e.delta;
    if (d?.type === "text") chunks.push(d.text);
    else if (d?.type) console.log("  [delta]", d.type, JSON.stringify(d).slice(0, 120));
  } else if (e.type === "message_end") {
    const m = e.message;
    if (m?.role === "assistant") {
      console.log("  [assistant] stopReason:", m.stopReason,
        "| content:", JSON.stringify(m.content).slice(0, 300),
        "| usage:", JSON.stringify(m.usage?.totalTokens));
    }
  } else if (e.type === "turn_end") {
    const m = e.message;
    if (m?.stopReason === "error") {
      console.log("  [turn_end error]", JSON.stringify(m.errorMessage ?? m.error ?? m).slice(0, 500));
    }
  } else if (e.type === "auto_retry_start") {
    console.log("  [retry]", JSON.stringify(e).slice(0, 300));
  }
});
console.log("事件统计（结束时打印）");

try {
  await session.prompt("只回两个字：收到");
  await session.waitForIdle();
  console.log("回复:", JSON.stringify(chunks.join("")));
} catch (err) {
  console.log("prompt 失败:", err.message);
} finally {
  console.log("事件类型统计:", JSON.stringify([...seen.entries()]));
  unsub();
  await session.dispose?.();
  fs.rmSync(ws, { recursive: true, force: true });
}
process.exit(0);
