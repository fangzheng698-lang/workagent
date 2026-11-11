/**
 * 决定性实验：直接用 pinned model 发请求 vs 通过 session 发。
 *
 * 目的：解释"compat 已正确解析为 supportsDeveloperRole:false，但 session
 * 仍然发 role:developer"。如果 direct 通、session 不通，说明 session 内部
 * 用的不是我们传进去的那个 model 对象。
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession, ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { MemoryCredentialStore } from "../dist-electron/plugins/enterprise/memory/memory-credential-store.js";

const env = Object.fromEntries(
  fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")
    .filter(l => l.trim() && !l.trim().startsWith("#"))
    .map(l => { const i = l.indexOf("="); return [l.slice(0,i).trim(), l.slice(i+1).trim()]; }));
for (const [k, v] of Object.entries(env)) process.env[k] = v;

// 代理：记录每次请求的 role 列表
const log = [];
const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks).toString("utf-8");
    let roles = [];
    try { roles = JSON.parse(body).messages.map(m => m.role); } catch {}
    log.push({ url: req.url, roles });
    const up = await fetch("https://ai-api-gateway.app.baizhi.cloud/api/openai" + req.url, {
      method: req.method,
      headers: { Authorization: `Bearer ${env.CEREBRO_LLM_API_KEY}`, "Content-Type": "application/json" },
      body,
    });
    res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await up.arrayBuffer()));
  });
});
await new Promise(r => proxy.listen(0, "127.0.0.1", r));
const port = proxy.address().port;

const cfg = JSON.parse(fs.readFileSync(path.resolve("config/models.json"), "utf-8"));
cfg.providers.baizhi.baseUrl = `http://127.0.0.1:${port}`;
const tmpModels = path.join(os.tmpdir(), `m-${Date.now()}.json`);
fs.writeFileSync(tmpModels, JSON.stringify(cfg));

const runtime = await ModelRuntime.create({
  modelsPath: tmpModels,
  credentials: new MemoryCredentialStore(),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(runtime);
const model = reg.find("baizhi", "deepseek-v4-flash");
console.log("model.compat:", JSON.stringify(model.compat));

const ws = path.join(os.tmpdir(), `d-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });

// ① 直接用 model 建 session
const { session } = await createAgentSession({ cwd: ws, agentDir: ws, sessionManager: SessionManager.inMemory(ws), modelRuntime: runtime, model });
await session.prompt("只回两个字：收到").catch(() => {});
await session.waitForIdle().catch(() => {});

console.log("session 请求数:", log.length);
for (const l of log) console.log("  roles:", l.roles.join(","));

proxy.close();
await session.dispose?.();
fs.rmSync(ws, { recursive: true, force: true });
process.exit(0);
