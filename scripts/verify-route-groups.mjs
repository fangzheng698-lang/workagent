/**
 * 路由组 L1 真机数据门禁。
 *
 * 真实设置只读取 hash（~/Library/Application Support/cortex/cerebro-settings.json），
 * 三个真实端点形态的模型 + 模板在沙箱里跑完整链路：
 *   模板生成 → settings normalize 往返 → 生效组投影 → 三策略换路 → 审计落盘。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist-electron");
const { loadSettings, saveSettings } = await import(path.join(dist, "core/settings-store.js"));
const { decideModelRoute, routeKey } = await import(path.join(dist, "core/model-route.js"));
const {
  buildRouteGroupTemplates, sanitizeRouteGroups, resolveRouteProjection, activeRouteGroup,
} = await import(path.join(dist, "core/route-groups.js"));
const { OutcomeStore } = await import(path.join(dist, "core/outcome-store.js"));
const {
  emptyTelemetry, recordRouteSample, summarizeRoute,
} = await import(path.join(dist, "core/route-telemetry.js"));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const hashOf = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const realSettings = path.join(os.homedir(), "Library/Application Support/cortex/cerebro-settings.json");
const beforeHash = fs.existsSync(realSettings) ? hashOf(realSettings) : null;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-route-groups-"));

/* 三个端点取真实配置形态（provider/model/baseUrl/key 都是用户会填的那几项）。 */
const models = [
  { id: "model-a", name: "主力 DeepSeek", baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-test-primary", model: "deepseek-v4-flash", providerId: "deepseek", api: "openai-completions" },
  { id: "model-b", name: "备用 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "test-glm-key", model: "glm-5.1", providerId: "zhipu", api: "openai-completions" },
  { id: "model-c", name: "兜底 Kimi", baseUrl: "https://api.moonshot.cn/v1", apiKey: "test-kimi-key", model: "kimi-k2.5", providerId: "moonshot", api: "openai-completions" },
];
const selected = { providerId: models[0].providerId, model: models[0].model };

console.log("阶段 A：模板生成（真实端点形态，主路自动排除）");
const templates = buildRouteGroupTemplates(models, selected);
check("五组模板齐全", templates.length === 5, `实际 ${templates.length}`);
check("策略依次 ordered / rotate / least-used / usage / fastest",
  JSON.stringify(templates.map((t) => t.group?.strategy)) ===
    JSON.stringify(["ordered", "rotate", "least-used", "usage", "fastest"]));
check("成员不含主路", templates.every((t) => !t.group?.members.some(
  (m) => m.providerId === selected.providerId && m.model === selected.model)));
check("每组两名成员", templates.every((t) => t.group?.members.length === 2));
check("单模型不硬凑组", buildRouteGroupTemplates([models[0]], selected).every((t) => t.group === null));

console.log("\n阶段 B：设置往返（normalize 必须显式收录新字段）");
fs.writeFileSync(path.join(sandbox, "cerebro-settings.json"), JSON.stringify({
  gateway: { ...models[0] },
  models,
  fallbackChain: [{ providerId: models[1].providerId, model: models[1].model }],
  routeGroups: templates.map((t) => t.group),
  activeRouteGroupId: "spread-evenly",
}), "utf8");
const loaded = loadSettings(sandbox);
check("routeGroups 没被 normalize 洗掉", (loaded.routeGroups ?? []).length === 5,
  `实际 ${(loaded.routeGroups ?? []).length}`);
check("activeRouteGroupId 保留", loaded.activeRouteGroupId === "spread-evenly",
  `实际 ${loaded.activeRouteGroupId}`);
const dirty = sanitizeRouteGroups([...templates.map((t) => t.group),
  { id: "bad", name: "非法策略", strategy: "magic", members: [{ providerId: "x", model: "y" }] }]);
check("非法策略被清洗", dirty.length === 5);
saveSettings(sandbox, loaded);
check("落盘后回读仍是五组", loadSettings(sandbox).routeGroups?.length === 5);

console.log("\n阶段 C：生效组投影（不改主路）");
const projection = resolveRouteProjection(loaded);
check("生效组投影出 rotate 与两组备用", projection.strategy === "rotate" && projection.chain.length === 2,
  `实际 ${projection.strategy}/${projection.chain.length}`);
check("关闭组后回落旧链", resolveRouteProjection({ ...loaded, activeRouteGroupId: "" }).strategy === "ordered");
check("停用的组不被投影", activeRouteGroup(loaded.routeGroups, "never-stuck")?.strategy === "ordered");
check("投影不含主路", !projection.chain.some((r) => routeKey(r) === routeKey(selected)));

console.log("\n阶段 D：三策略真链路换路");
const base = (strategy, state, telemetry) => decideModelRoute({
  reason: "retry", selected, chain: projection.chain, strategy, state,
  ...(telemetry ? { telemetry } : {}),
  sameRouteAttempts: 2, failure: { kind: "transient" },
});
const ordered1 = base("ordered");
check("ordered 换到第一条", routeKey(ordered1.route) === routeKey(projection.chain[0]));
const ordered2 = base("ordered", ordered1.state);
check("ordered 继续换到第二条", routeKey(ordered2.route) === routeKey(projection.chain[1]));
const rotate1 = base("rotate");
const rotate2 = base("rotate", rotate1.state);
check("rotate 第二条另起一条（不回跳刚失败的路）",
  routeKey(rotate2.route) !== routeKey(rotate1.route),
  `${routeKey(rotate1.route)} → ${routeKey(rotate2.route)}`);
const usage = { [routeKey(projection.chain[0])]: 5, [routeKey(projection.chain[1])]: 0 };
const least = base("least-used", { index: 0, rejected: [], usage });
check("least-used 选计数更少的那条", routeKey(least.route) === routeKey(projection.chain[1]));
const telemetry = [
  [projection.chain[0], 800], [projection.chain[0], 900], [projection.chain[0], 700],
  [projection.chain[1], 120],
].reduce((acc, [route, ms]) => recordRouteSample(acc, routeKey(route), { ok: true, latencyMs: ms }),
  emptyTelemetry());
const byUsage = base("usage", { index: 0, rejected: [] }, telemetry);
check("usage 选真实回复次数更少的那条", routeKey(byUsage.route) === routeKey(projection.chain[1]));
const byFastest = base("fastest", { index: 0, rejected: [] }, telemetry);
check("fastest 选实测更快的那条", routeKey(byFastest.route) === routeKey(projection.chain[1]));
check("五策略鉴权失败都不换路",
  ["ordered", "rotate", "least-used", "usage", "fastest"].every((s) => decideModelRoute({
    reason: "retry", selected, chain: projection.chain, strategy: s,
    sameRouteAttempts: 2, failure: { kind: "auth" },
  }).stayedBecause !== "switched"));

console.log("\n阶段 E：换路审计落盘（不污染工具 trace）");
const outcomes = new OutcomeStore(sandbox);
outcomes.append("route_decision", { from: routeKey(selected), to: routeKey(rotate1.route), strategy: "rotate" });
const lines = fs.readFileSync(path.join(sandbox, ".cerebro", "outcomes.jsonl"), "utf8").trim().split("\n");
const rec = JSON.parse(lines[lines.length - 1]);
check("route_decision 写穿", rec.kind === "route_decision");
check("审计含策略与目的地", rec.payload.strategy === "rotate" && rec.payload.to.includes("glm-5.1"));
check("审计无密钥", !lines.join("\n").includes("sk-test-primary"));

console.log("\n阶段 E2：L2 遥测采样与恢复");
const sampleKey = routeKey(projection.chain[1]);
let replay = emptyTelemetry();
for (const rec of outcomes.readAll()) {
  if (rec.kind !== "route_sample") continue;
  replay = recordRouteSample(replay, rec.payload.route, {
    ok: rec.payload.ok === true,
    ...(typeof rec.payload.latencyMs === "number" ? { latencyMs: rec.payload.latencyMs } : {}),
  });
}
check("尚未开启 L2 策略时审计文件无 route_sample", outcomes.readAll().every((r) => r.kind !== "route_sample"));
outcomes.append("route_sample", { route: sampleKey, ok: true, latencyMs: 120 });
outcomes.append("route_sample", { route: sampleKey, ok: false });
replay = emptyTelemetry();
for (const rec of outcomes.readAll()) {
  if (rec.kind !== "route_sample") continue;
  replay = recordRouteSample(replay, rec.payload.route, {
    ok: rec.payload.ok === true,
    ...(typeof rec.payload.latencyMs === "number" ? { latencyMs: rec.payload.latencyMs } : {}),
  });
}
const summary = summarizeRoute(replay, sampleKey);
check("route_sample 写穿并可重放", summary.calls === 2 && summary.failures === 1 && summary.avgLatencyMs === 120,
  JSON.stringify(summary));
check("重放后的遥测能驱动 fastest", routeKey(base("fastest", { index: 0, rejected: [] }, replay).route) === sampleKey);

console.log("\n阶段 F：UI 产物与真实文件守恒");
const bundle = fs.readdirSync(path.join(root, "dist2", "assets")).find((f) => f.endsWith(".js"));
const ui = bundle ? fs.readFileSync(path.join(root, "dist2", "assets", bundle), "utf8") : "";
check("UI 产物含五张模板卡片",
  ["永不卡住", "均匀分担", "最省优先", "调用最少", "响应最快"].every((s) => ui.includes(s)));
check("UI 产物含 L2 策略标签", ui.includes("least-used") && ui.includes("fastest"));
check("真实设置文件未动", beforeHash === null || hashOf(realSettings) === beforeHash);
check("沙箱外零写入", !fs.existsSync(path.join(os.homedir(), "Library/Application Support/cortex", ".revocations.json")));

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
