/**
 * 抓 Pi 实际发给网关的请求体，和裸请求对比，定位网关不接受的字段。
 *
 * 做法：起一个本地代理，把 Pi 的 baseUrl 指向它，记录完整 body 后转发。
 * 这样不用猜 SDK 发了什么。
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAgentSession,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { MemoryCredentialStore } from "../dist-electron/plugins/enterprise/memory/memory-credential-store.js";

const env = Object.fromEntries(
  fs
    .readFileSync(path.resolve(".env.local"), "utf-8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
);
const realBase = env.CEREBRO_LLM_BASE_URL.replace(/\/$/, "");
const key = env.CEREBRO_LLM_API_KEY;

// 本地代理
let captured = null;
const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks).toString("utf-8");
    captured = body;
    const url = realBase + req.url;
    try {
      const upstream = await fetch(url, {
        method: req.method,
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: req.method === "GET" ? undefined : body,
      });
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const port = proxy.address().port;
const proxyBase = `http://127.0.0.1:${port}`;

// 用代理地址重写 models.json（临时文件，不动原配置）
const cfg = JSON.parse(fs.readFileSync(path.resolve("config/models.json"), "utf-8"));
cfg.providers.baizhi.baseUrl = proxyBase;
const tmpModels = path.join(os.tmpdir(), `models-proxy-${Date.now()}.json`);
fs.writeFileSync(tmpModels, JSON.stringify(cfg, null, 2));
process.env.CEREBRO_LLM_API_KEY = key;

const runtime = await ModelRuntime.create({
  modelsPath: tmpModels,
  credentials: new MemoryCredentialStore(),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(runtime);
const model = reg.find("baizhi", "deepseek-v4-flash");

const ws = path.join(os.tmpdir(), `cerebro-cap-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });

const { session } = await createAgentSession({
  cwd: ws,
  agentDir: ws,
  sessionManager: SessionManager.inMemory(ws),
  modelRuntime: runtime,
  model,
});

await session.prompt("只回两个字：收到").catch(() => {});
await session.waitForIdle().catch(() => {});

console.log("\n=== Pi 发出的请求体 ===");
if (captured) {
  const j = JSON.parse(captured);
  console.log("顶层字段:", Object.keys(j).join(", "));
  console.log("model:", j.model);
  console.log("stream:", j.stream);
  console.log("messages 数:", j.messages?.length);
  console.log("tools 数:", j.tools?.length ?? 0);
  console.log("\n完整（前 1500 字符）:\n" + captured.slice(0, 1500));
} else {
  console.log("(没抓到)");
}

proxy.close();
await session.dispose?.();
fs.rmSync(ws, { recursive: true, force: true });
process.exit(0);
