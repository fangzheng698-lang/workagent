/**
 * 真实换路探针：本地假网关，不打外部模型。
 *
 * 主路每次返回 503。备用路返回一句正常回复。
 * 过的标准不是「函数说会换」，而是备用端口真的收到了请求。
 * 主路在换之前可以重试，但备用收到请求后，主路不应再被打。
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  createAgentSession,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";


async function runProbe() {
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const esbuildBin = fs
  .readdirSync(path.join(root, "node_modules/@esbuild"))
  .map((d) => path.join(root, "node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("FAIL 找不到 esbuild");
  process.exit(1);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-route-live-"));
const bundle = path.join(tmp, "route.mjs");
execFileSync(esbuildBin, [
  path.join(root, "electron/cerebro/model-route.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${bundle}`,
], { stdio: "pipe" });
const { VIRTUAL_ROUTE_ID, classifyRouteFailure, decideModelRoute, rememberPhysicalRoute, rememberRouteError } = await import(pathToFileURL(bundle).href);

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

const primaryHits = [];
const backupHits = [];
const primaryUrls = [];
const routeLog = [];
const primary = await listen((req, res) => {
  primaryUrls.push(req.url ?? "");
  primaryHits.push(Date.now());
  res.writeHead(503, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "503 service unavailable", type: "server_error" } }));
});
const backup = await listen((_req, res) => {
  backupHits.push(Date.now());
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = {
    id: "probe",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: "备用已接通" }, finish_reason: null }],
  };
  const done = {
    id: "probe",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`);
});

const catalog = {
  providers: {
    primary: {
      name: "primary",
      baseUrl: `http://127.0.0.1:${primary.port}/v1`,
      api: "openai-completions",
      apiKey: "sk-primary",
      compat: { supportsDeveloperRole: false },
      models: [{
        id: "model-a", name: "model-a", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 1024,
      }],
    },
    "backup--fb1": {
      name: "backup--fb1",
      baseUrl: `http://127.0.0.1:${backup.port}/v1`,
      api: "openai-completions",
      apiKey: "sk-backup",
      compat: { supportsDeveloperRole: false },
      models: [{
        id: "model-b", name: "model-b", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 1024,
      }],
    },
  },
};
const modelsPath = path.join(tmp, "models.json");
fs.writeFileSync(modelsPath, JSON.stringify(catalog));

const runtime = await ModelRuntime.create({
  modelsPath,
  credentials: new (class {
    constructor() { this.store = new Map(); }
    async read(id) { return this.store.get(id); }
    async list() { return [...this.store.keys()].map((providerId) => ({ providerId, type: "api_key" })); }
    async modify(id, fn) {
      const next = await fn(this.store.get(id));
      if (next !== undefined) this.store.set(id, next);
      return this.store.get(id);
    }
    async delete(id) { this.store.delete(id); }
  })(),
  modelsStorePath: path.join(tmp, "models-store.json"),
  allowModelNetwork: false,
});
const registry = new ModelRegistry(runtime);
const pinned = registry.find("primary", "model-a");
const backupModel = registry.find("backup--fb1", "model-b");
if (!pinned || !backupModel) {
  console.log("FAIL 目录里的模型没建出来", registry.getError());
  process.exit(1);
}

const selected = { providerId: "primary", model: "model-a" };
const chain = [{ providerId: "backup", model: "model-b" }];
const registered = new Map([["backup\nmodel-b", { providerId: "backup--fb1", model: "model-b" }]]);
const notices = [];
let attemptsOnRoute = 0;
// 与运行时同一缺口：Pi 重试不交 failed，错误要在 agent_end 里自己记下。
let pendingError = "";
let routeState;
runtime.registerVirtualModel({
  provider: "primary",
  id: VIRTUAL_ROUTE_ID,
  name: "route",
  contextWindow: 128000,
  maxTokens: 1024,
  route(request) {
    const fromSdk = request.failed?.message?.errorMessage ?? request.failed?.errorMessage;
    const errorMessage = fromSdk || pendingError || request.state?.lastError;
    if (request.reason === "retry" && errorMessage) pendingError = "";
    routeLog.push({
      reason: request.reason,
      errorMessage: errorMessage ?? "",
      fromSdk: Boolean(fromSdk),
    });
    const decision = decideModelRoute({
      reason: request.reason,
      selected,
      chain,
      state: request.state ?? routeState,
      failure: request.reason === "retry" ? classifyRouteFailure(errorMessage) : undefined,
      sameRouteAttempts: attemptsOnRoute,
    });
    if (request.reason === "user") attemptsOnRoute = 0;
    if (request.reason === "retry") attemptsOnRoute += 1;
    if (decision.stayedBecause === "switched") attemptsOnRoute = 0;
    if (decision.notice) notices.push(decision.notice);
    const resolved = registered.get(`${decision.route.providerId}\n${decision.route.model}`) ?? decision.route;
    const physical = runtime.getPhysicalModel(resolved.providerId, resolved.model)
      ?? runtime.getPhysicalModel(pinned.provider, pinned.id);
    if (!physical) throw new Error(`探针找不到物理模型 ${resolved.providerId}/${resolved.model}`);
    routeState = rememberPhysicalRoute(decision.state, { providerId: physical.provider, model: physical.id });
    routeLog[routeLog.length - 1].decided = decision.route.model;
    routeLog[routeLog.length - 1].physical = `${physical.provider}/${physical.id}`;
    routeLog[routeLog.length - 1].stayed = decision.stayedBecause;
    return { model: physical, thinkingLevel: request.thinkingLevel, state: routeState };
  },
});
const virtual = new ModelRegistry(runtime).find("primary", VIRTUAL_ROUTE_ID);
if (!virtual) {
  console.log("FAIL 虚拟模型没注册上");
  process.exit(1);
}

const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
const settings = SettingsManager.inMemory({
  retry: { enabled: true, maxRetries: 3, baseDelayMs: 20, maxAgentDelayMs: 50 },
});
const { session } = await createAgentSession({
  cwd: ws,
  agentDir: tmp,
  sessionManager: SessionManager.inMemory(ws),
  settingsManager: settings,
  modelRuntime: runtime,
  model: virtual,
  tools: [],
});

const events = [];
session.subscribe((event) => {
  if (event?.type === "agent_end") {
    const message = [...(event.messages ?? [])].reverse().find((m) => m.role === "assistant");
    if (message?.stopReason === "error" && message.errorMessage) {
      pendingError = message.errorMessage;
      routeState = rememberRouteError(routeState, message.errorMessage);
    }
  }
  if (event?.type === "auto_retry_start" || event?.type === "auto_retry_end" || event?.type === "agent_end") {
    events.push({ type: event.type, success: event.success, error: event.errorMessage ?? event.finalError ?? "" });
  }
});
const started = Date.now();
let promptError = "";
try {
  await session.prompt("只回四个字：收到备用");
} catch (err) {
  promptError = err instanceof Error ? err.message : String(err);
}
await session.waitForIdle?.().catch(() => {});

const primaryBeforeBackup = backupHits.length === 0
  ? primaryHits.length
  : primaryHits.filter((t) => t <= backupHits[0]).length;
const primaryAfterBackup = backupHits.length === 0
  ? 0
  : primaryHits.filter((t) => t > backupHits[0]).length;

primary.server.close();
backup.server.close();
if (typeof session.dispose === "function") {
  const disposed = session.dispose();
  if (disposed && typeof disposed.catch === "function") await disposed.catch(() => {});
}

  return { ok: backupHits.length >= 1 && primaryBeforeBackup >= 2 && primaryAfterBackup === 0 && notices.length >= 1, report: {
    elapsedMs: Date.now() - started,
    primaryHits: primaryHits.length,
    backupHits: backupHits.length,
    primaryBeforeBackup,
    primaryAfterBackup,
    notices,
    promptError,
    primaryUrls,
    routeLog,
    events,
    sessionModel: session.model?.id ?? null,
  } };
}

let last = null;
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    last = await runProbe();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (attempt < 3 && /EPIPE|找不到物理模型|Failed to load models.json/.test(message)) continue;
    throw err;
  }
  if (last.ok) break;
  const blob = JSON.stringify(last.report);
  if (attempt < 3 && /EPIPE|找不到物理模型|Failed to load models.json/.test(blob)) continue;
  break;
}
console.log(JSON.stringify(last.report, null, 2));
if (!last.ok) {
  console.log("FAIL 备用路没有在主路失败后接住请求");
  process.exit(1);
}
console.log("PASS 主路失败后，请求改打到了备用路");
process.exit(0);
