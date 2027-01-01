/**
 * panel 通道门禁 —— 插件面板的声明、逐版本审批、注入隔离三条线全验。
 *
 * ## 守的三件事
 *
 * 1. **装 ≠ 批**：manifest 里声明 panels 只代表解析出来了；审批状态由
 *    panel-approvals 判定（unapproved / approved / stale），判据是 entry
 *    内容的 sha256 —— 插件一更新，旧审批自动作废（stale），必须重新批。
 *    撤销随时可做。审批存储 fail-closed：审批文件坏了 = 全部未批，
 *    绝不做"半页恢复"。
 * 2. **注入隔离**：面板在 sandbox iframe（allow-scripts、无
 *    allow-same-origin）里加载，postMessage 桥按白名单收发。断言渲染层
 *    没有 allow-same-origin —— 这条防的是后来者"顺手"把 iframe 沙箱
 *    放宽成同源。
 * 3. **加载地址只给已审批的**：panels:list 对 unapproved/stale 返回
 *    abs=null —— 未审批的面板连 URL 都拿不到，这是注入最后一道门。
 *
 * 运行：node scripts/verify-panel-channel.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
	try {
		fn();
		console.log(`✅ ${label}`);
	} catch (e) {
		console.log(`❌ ${label}\n   ${e.message}`);
		fails++;
	}
};

/* ── 转译真源码 ── */
const esbuildBin = fs
	.readdirSync(path.resolve("node_modules/@esbuild"))
	.map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
	.find((p) => fs.existsSync(p));
if (!esbuildBin) {
	console.log("❌ 找不到 esbuild 平台二进制");
	process.exit(1);
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-panel-channel-"));
const transpile = (src, out) => {
	const target = path.join(tmpDir, out);
	execFileSync(esbuildBin, [path.resolve(src), "--bundle", "--format=esm", "--platform=node", `--outfile=${target}`], { stdio: "pipe" });
	return pathToFileURL(target).href;
};
const manifestMod = await import(transpile("electron/core/plugin-manifest.ts", "plugin-manifest.mjs"));
const approvalsMod = await import(transpile("electron/core/panel-approvals.ts", "panel-approvals.mjs"));
const panelDataMod = await import(transpile("electron/core/panel-data.ts", "panel-data.mjs"));

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const mainCode = stripComments(fs.readFileSync(path.resolve("electron/main.ts"), "utf8"));
const renderSrc = fs.readFileSync(path.resolve("src/PluginPanels.tsx"), "utf8");
const renderCode = stripComments(renderSrc);
const tabsCode = stripComments(fs.readFileSync(path.resolve("src/panel-tabs.ts"), "utf8"));
const settingsCode = stripComments(fs.readFileSync(path.resolve("src/pages/SettingsPage.tsx"), "utf8"));
const preloadCode = stripComments(fs.readFileSync(path.resolve("electron/preload.ts"), "utf8"));
const bridgeSrc = fs.readFileSync(path.resolve("src/bridge.ts"), "utf8");

/* ══════════ ① manifest：panels 通道声明与校验 ══════════ */

const fixture = fs.mkdtempSync(path.join(tmpDir, "plugin-"));
const PLUGIN = {
	id: "demo-panels",
	name: "演示面板",
	panels: [{ id: "workbench", title: "训练工作台", entry: "panel.html" }],
};

const writePlugin = (mutate) => {
	fs.rmSync(fixture, { recursive: true, force: true });
	fs.mkdirSync(fixture, { recursive: true });
	const manifest = structuredClone(PLUGIN);
	if (mutate) mutate(manifest);
	fs.writeFileSync(path.join(fixture, "plugin.json"), JSON.stringify(manifest));
	fs.writeFileSync(path.join(fixture, "panel.html"), "<!doctype html><html><body>panel</body></html>");
	return () => fs.readFileSync(path.join(fixture, "panel.html"));
};

check("★ 合法 panels：解析出面板，entry hash 是 64 位 sha256", () => {
	writePlugin();
	const r = manifestMod.loadPlugin(fixture);
	assert.ok(r.ok, "插件应装载成功");
	const panels = r.ok ? r.panels : [];
	assert.equal(panels.length, 1);
	assert.equal(panels[0].id, "workbench");
	assert.equal(panels[0].title, "训练工作台");
	assert.match(panels[0].hash, /^[0-9a-f]{64}$/);
});

check("entry 缺文件 → 记 issue 跳过该项，插件其余照常装载", () => {
	writePlugin();
	fs.rmSync(path.join(fixture, "panel.html"));
	const r = manifestMod.loadPlugin(fixture);
	assert.ok(r.ok, "缺 entry 文件不该拖垮整个插件");
	assert.equal((r.ok ? r.panels : []).length, 0);
	assert.ok((r.ok ? r.issues : []).some((i) => i.rule === "panels" && /不存在/.test(i.message)));
});

for (const [label, mutate, frag] of [
	["缺 title", (m) => { delete m.panels[0].title; }, /缺 title/],
	["entry 绝对路径", (m) => { m.panels[0].entry = "/etc/passwd.html"; }, /entry 不合法/],
	["entry 带 ..", (m) => { m.panels[0].entry = "../escape.html"; }, /entry 不合法/],
	["entry 非 html", (m) => { m.panels[0].entry = "panel.js"; }, /entry 不合法/],
	["面板 id 不合法", (m) => { m.panels[0].id = "Bad Id"; }, /id 不合法/],
]) {
	check(`manifest 校验拒绝：${label}`, () => {
		writePlugin(mutate);
		const r = manifestMod.loadPlugin(fixture);
		const issues = r.ok ? r.issues : r.issues;
		assert.ok(issues.some((i) => i.rule === "panels" && frag.test(i.message)), `期望命中 ${frag}，实际 ${JSON.stringify(issues)}`);
	});
}

check("重复面板 id 只进一个", () => {
	writePlugin((m) => m.panels.push({ id: "workbench", title: "重复", entry: "panel.html" }));
	const r = manifestMod.loadPlugin(fixture);
	assert.equal((r.ok ? r.panels : []).length, 1);
	assert.ok((r.ok ? r.issues : []).some((i) => /面板 id 重复/.test(i.message)));
});

/* ══════════ ② 逐版本审批：三态判定 + fail-closed 存储 ══════════ */

const home = fs.mkdtempSync(path.join(tmpDir, "home-"));
const readFile = writePlugin();
const loaded = manifestMod.loadPlugin(fixture);
const panel = loaded.ok ? loaded.panels[0] : null;
const { loadPanelApprovals, approvePanel, revokePanel, panelState, panelApprovalsPath } = approvalsMod;

check("★ 初始 unapproved：没批的连状态都不该是可注入", () => {
	assert.equal(panelState(panel.hash, loadPanelApprovals(home)[`${PLUGIN.id}/workbench`]), "unapproved");
});

check("★ 批准 → approved；记录的 hash 是批下那刻的文件指纹", () => {
	approvePanel(home, { pluginId: PLUGIN.id, panelId: "workbench", hash: panel.hash });
	const map = loadPanelApprovals(home);
	assert.equal(panelState(panel.hash, map[`${PLUGIN.id}/workbench`]), "approved");
	assert.match(map[`${PLUGIN.id}/workbench`].approvedAt, /^\d{4}-\d{2}-\d{2}T/);
});

check("★ 插件更新改了 entry → 旧审批作废（stale），更新不继承审批权", () => {
	fs.writeFileSync(path.join(fixture, "panel.html"), "<!doctype html><html><body>UPDATED</body></html>");
	const newHash = (manifestMod.loadPlugin(fixture).ok ? manifestMod.loadPlugin(fixture).panels[0] : null).hash;
	assert.notEqual(newHash, panel.hash, "文件变了 hash 必须变");
	assert.equal(panelState(newHash, loadPanelApprovals(home)[`${PLUGIN.id}/workbench`]), "stale");
});

check("★ 重新审批新版本 → 恢复 approved；撤销 → 回 unapproved（幂等）", () => {
	const newHash = (manifestMod.loadPlugin(fixture).ok ? manifestMod.loadPlugin(fixture).panels[0] : null).hash;
	approvePanel(home, { pluginId: PLUGIN.id, panelId: "workbench", hash: newHash });
	assert.equal(panelState(newHash, loadPanelApprovals(home)[`${PLUGIN.id}/workbench`]), "approved");
	assert.deepEqual(revokePanel(home, PLUGIN.id, "workbench"), { ok: true, existed: true });
	assert.equal(panelState(newHash, loadPanelApprovals(home)[`${PLUGIN.id}/workbench`]), "unapproved");
	assert.deepEqual(revokePanel(home, PLUGIN.id, "workbench"), { ok: true, existed: false }, "重复撤销幂等");
});

check("★ fail-closed：审批文件损坏 = 全部未批，绝不半页恢复", () => {
	approvePanel(home, { pluginId: PLUGIN.id, panelId: "workbench", hash: panel.hash });
	fs.writeFileSync(panelApprovalsPath(home), "{ 这不是 JSON");
	assert.deepEqual(loadPanelApprovals(home), {}, "解析失败必须返回空表");
	fs.writeFileSync(panelApprovalsPath(home), "[1,2,3]");
	assert.deepEqual(loadPanelApprovals(home), {}, "数组形态也拒收");
	assert.equal(panelState(panel.hash, loadPanelApprovals(home)[`${PLUGIN.id}/workbench`]), "unapproved");
	/* 审批表里键与内容不一致的脏行也要滤掉 */
	fs.writeFileSync(panelApprovalsPath(home), JSON.stringify({ "x/y": { pluginId: "a", panelId: "b", hash: "z" } }));
	assert.deepEqual(loadPanelApprovals(home), {});
});

/* ══════════ ③ main.ts 接线：加载地址只给已审批的 ══════════ */

check("★ 三个 IPC handler 注册（list / approve / revoke）", () => {
	assert.match(mainCode, /ipcMain\.handle\("cerebro:panels:list"/);
	assert.match(mainCode, /ipcMain\.handle\("cerebro:panels:approve"/);
	assert.match(mainCode, /ipcMain\.handle\("cerebro:panels:revoke"/);
});

check("★ abs 只对 approved 返回，unapproved/stale 连 URL 都拿不到", () => {
	const at = mainCode.indexOf('"cerebro:panels:list"');
	const handler = mainCode.slice(at, mainCode.indexOf("ipcMain.handle", at + 20));
	assert.match(handler, /state === "approved" \? panel\.abs : null/);
});

check("approve 前校验插件与面板存在（不存在的批不进去）", () => {
	const at = mainCode.indexOf('"cerebro:panels:approve"');
	const handler = mainCode.slice(at, mainCode.indexOf("ipcMain.handle", at + 20));
	assert.match(handler, /插件或面板不存在/);
	assert.match(handler, /panel\.hash/, "审批记录的必须是装载时算出的 hash，不是前端传的");
});

/* ══════════ ④ 渲染层：sandbox iframe + 白名单桥 ══════════ */

check("★ iframe 沙箱只有 allow-scripts，绝无 allow-same-origin", () => {
	const m = /sandbox="([^"]*)"/.exec(renderSrc);
	assert.ok(m, "找不到 sandbox 属性");
	assert.equal(m[1], "allow-scripts", `sandbox 白名单必须恰为 allow-scripts，实际 "${m[1]}"`);
	assert.ok(!m[1].includes("allow-same-origin"), "same-origin 一放，file:// 同源等于放弃隔离");
});

check("★ postMessage 桥按白名单收发，且校验消息来源是自己的 iframe", () => {
	assert.match(renderSrc, /PANEL_MESSAGE_TYPES = new Set\(/);
	assert.match(renderSrc, /e\.source !== iframeRef\.current\?\.contentWindow/, "来源不是自己的 iframe 消息必须丢弃");
	const setAt = renderSrc.indexOf("PANEL_MESSAGE_TYPES");
	const setBlock = renderSrc.slice(setAt, renderSrc.indexOf("}", setAt) + 1);
	assert.match(setBlock, /"ready"/);
});

check("★ 无已审批面板时不渲染任何 iframe（空态拒绝）", () => {
	const emptyAt = renderSrc.indexOf("!approved.length");
	assert.ok(emptyAt > 0, "找不到空态分支");
	const emptyBlock = renderSrc.slice(emptyAt, renderSrc.indexOf("const active", emptyAt));
	assert.ok(!/<iframe/.test(emptyBlock), "空态分支里不允许出现 iframe");
});

check("panel-tabs：plugin 标签存在，且无面板时 openExtra 拒绝", () => {
	assert.match(tabsCode, /"plugin"/);
	assert.match(tabsCode, /pluginPanelsReady/);
	assert.match(tabsCode, /还没有已启用的插件面板/);
});

check("设置页：面板审批/撤销入口在位", () => {
	assert.match(settingsCode, /panelsApprove|panelsRevoke/);
	assert.match(settingsCode, /启用面板|停用面板/);
});

check("bridge / preload 透传齐全", () => {
	assert.match(bridgeSrc, /panelsList\(\): Promise<PanelView\[\]>/);
	assert.match(bridgeSrc, /interface PanelView/, "PanelView 类型必须在 bridge 导出（设置页与面板容器共用）");
	assert.match(preloadCode, /cerebro:panels:list/);
	assert.match(preloadCode, /cerebro:panels:approve/);
	assert.match(preloadCode, /cerebro:panels:revoke/);
});

/* ══════════ ⑤ 数据通道（T1）：kind 白名单裁决在主进程 ══════════ */

const { parsePanelDataRequest, panelDataOk, panelDataError, PANEL_DATA_KINDS, PANEL_REQUEST_TIMEOUT_MS } = panelDataMod;

check("★ 信封解析：合法 request 通过，kind 必须在白名单", () => {
	assert.deepEqual(PANEL_DATA_KINDS, ["trajectory", "export-training", "training-samples", "train-submit", "train-status"], "白名单加类型必须改这里+main.ts 两处");
	const ok = parsePanelDataRequest({ type: "request", requestId: "r1", payload: { kind: "trajectory" } });
	assert.ok(ok && ok.kind === "trajectory" && ok.requestId === "r1");
});

check("★ 信封拒绝：非 request / requestId 超限 / payload 形态坏 / 未知 kind → 全部 null", () => {
	assert.equal(parsePanelDataRequest({ type: "ready" }), null);
	assert.equal(parsePanelDataRequest({ type: "request", requestId: "x".repeat(65), payload: { kind: "trajectory" } }), null);
	assert.equal(parsePanelDataRequest({ type: "request", requestId: "", payload: { kind: "trajectory" } }), null);
	assert.equal(parsePanelDataRequest({ type: "request", requestId: "r2", payload: "not-an-object" }), null);
	assert.equal(parsePanelDataRequest({ type: "request", requestId: "r3", payload: { kind: "readAnyFile" } }), null, "白名单外 kind 必须拒");
	assert.equal(parsePanelDataRequest({ type: "request", requestId: "r4", payload: { kind: "trajectory", args: [1, 2] } }), null, "数组形态 args 拒");
});

check("★ 响应信封：成功带 data，失败带 error（截 200 字）且都回 requestId", () => {
	assert.deepEqual(panelDataOk("r5", { a: 1 }), { requestId: "r5", ok: true, data: { a: 1 } });
	const err = panelDataError("r6", "x".repeat(500));
	assert.equal(err.ok, false);
	assert.ok(err.error.length <= 200, "错误文本必须截断，防面板塞爆内存");
	assert.equal(err.requestId, "r6");
});

check("★ main.ts：panel:data handler 在位，复用 runtime 轨迹投影，不自己读文件路径", () => {
	assert.match(mainCode, /ipcMain\.handle\("cerebro:panel:data"/);
	const at = mainCode.indexOf('"cerebro:panel:data"');
	const handler = mainCode.slice(at, mainCode.indexOf("ipcMain.handle", at + 20));
	assert.match(handler, /parsePanelDataRequest/, "信封校验必须走 panel-data.ts 纯函数");
	assert.match(handler, /runtime\?\.call\("trajectory"\)/, "数据源必须复用 runtime 只读投影");
	// trajectory 分支（只读投影）不许自己读文件；export 分支合法写盘但路径固定
	const trajAt = handler.indexOf('parsed.kind === "trajectory"');
	const trajBlock = handler.slice(trajAt, handler.indexOf("parsed.kind === \"export-training\"", trajAt));
	assert.ok(!/readFileSync|readdir|path\.join\(/.test(trajBlock), "trajectory 分支不许出现文件读取/路径拼接——数据只来自 runtime 只读投影");
	assert.ok(!/args\.path|req\.path|args\.file/.test(handler), "路径不许由面板指定——导出落盘位置主进程说了算");
});

check("★ 渲染层：request 进白名单、转发校验 requestId、超时兜底在位", () => {
	const setAt = renderSrc.indexOf("PANEL_MESSAGE_TYPES");
	const setBlock = renderSrc.slice(setAt, renderSrc.indexOf("}", setAt) + 1);
	assert.match(setBlock, /"request"/);
	assert.match(renderSrc, /body\.requestId\.length === 0/, "空 requestId 必须丢弃");
	assert.match(renderSrc, /body\.requestId\.length > 64/, "超长 requestId 必须丢弃");
	assert.match(renderSrc, /window\.cerebro\?\.panelData/, "转发必须走主进程 IPC，渲染层不许自己读");
	assert.match(renderSrc, /type: "response"/, "响应必须回填到 iframe");
	assert.match(renderSrc, /超时/, "超时兜底文案在位");
	assert.ok(PANEL_REQUEST_TIMEOUT_MS === 8_000);
});

check("bridge / preload：panelData 透传齐全", () => {
	assert.match(bridgeSrc, /panelData\(req:/);
	assert.match(bridgeSrc, /type PanelDataResponse/);
	assert.match(preloadCode, /cerebro:panel:data/);
});

/* ══════════ ⑥ 事件推送（T2）：推信号、拉数据 ══════════ */

check("★ RuntimeEvent 有 trace-updated 类型，appendTrace 落盘成功后才 emit", () => {
	const rtSrc = stripComments(fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8"));
	assert.match(rtSrc, /\| \{ type: "trace-updated" \}/);
	const at = rtSrc.indexOf("private appendTrace");
	const body = rtSrc.slice(at, rtSrc.indexOf("private traceCount", at));
	const emitAt = body.indexOf("trace-updated");
	assert.ok(emitAt > body.indexOf("appendFileSync"), "emit 必须在 appendFileSync 成功之后");
	assert.ok(body.indexOf("appendFileSync") < emitAt && emitAt < body.indexOf("} catch"), "emit 在 append 与 catch 之间");
});

check("★ 治理清单双处登记 trace-updated（session-host 绕停放缓冲 + proxy 转发）", () => {
	for (const f of ["electron/session-host.ts", "electron/runtime-proxy.ts"]) {
		const src = stripComments(fs.readFileSync(path.resolve(f), "utf8"));
		assert.match(src, /"trace-updated"/, `${f} 缺 trace-updated——停放会话的轨迹信号会被缓冲吞掉`);
	}
});

check("★ main：panel:event 广播在治理观察口（非 pushFrom），零数据载荷", () => {
	const at = mainCode.indexOf("e.type === \"trace-updated\"");
	assert.ok(at > 0, "治理 sink 缺 trace-updated 分支");
	const block = mainCode.slice(at, at + 400);
	assert.match(block, /send\("panel:event"/);
	assert.match(block, /name: "trace-updated"/);
	const pushFromAt = mainCode.indexOf("function pushFrom");
	const pushFromBody = mainCode.slice(pushFromAt, mainCode.indexOf("function applyPreset"));
	assert.ok(!/trace-updated/.test(pushFromBody), "trace-updated 不能走 pushFrom——那里 source!==runtime 会吞掉停放会话信号");
});

check("★ 渲染层：事件白名单过滤 + 只发白名单名 + 零载荷信封", () => {
	assert.match(renderSrc, /PANEL_EVENT_NAMES = new Set\(/);
	const setAt = renderSrc.indexOf("PANEL_EVENT_NAMES");
	const setBlock = renderSrc.slice(setAt, renderSrc.indexOf("}", setAt) + 1);
	assert.match(setBlock, /"trace-updated"/);
	assert.match(renderSrc, /isPanelEventName\(e\?\.name\)/, "非白名单事件名必须丢弃");
	assert.match(renderSrc, /type: "event", name: e\.name/, "转发信封只有事件名，不带任何数据");
	assert.ok(!/postMessage\(\{ type: "event"[^}]*payload/.test(renderSrc), "event 信封不许带 payload");
});

check("bridge / preload：onPanelEvent 订阅与退订在位", () => {
	assert.match(bridgeSrc, /onPanelEvent\(cb: \(e: \{ name: string \}\) => void\): \(\) => void/);
	assert.match(preloadCode, /ipcRenderer\.on\("panel:event"/);
	assert.match(preloadCode, /removeListener\("panel:event"/, "必须返回退订函数");
});
/* ══════════ ⑦ 试点插件：训练数据导出面板 ══════════ */

const pilotRoot = path.resolve("plugins/training-export");
check("★ 试点插件 manifest 合法，装载出 workbench 面板（真实仓库目录）", () => {
	assert.ok(fs.existsSync(path.join(pilotRoot, "plugin.json")), "plugins/training-export/plugin.json 不存在");
	assert.ok(fs.existsSync(path.join(pilotRoot, "panel.html")), "panel.html 不存在");
	const r = manifestMod.loadPlugin(pilotRoot);
	assert.ok(r.ok, "试点插件应装载成功");
	const panels = r.ok ? r.panels : [];
	assert.equal(panels.length, 1);
	assert.equal(panels[0].id, "workbench");
});

check("★ export-training 纯逻辑：format 白名单 / 空内容拒 / 2MB 上限", () => {
	const mod = panelDataMod;
	assert.equal(typeof mod.parseTrainingExportArgs, "function");
	assert.ok(mod.parseTrainingExportArgs({ format: "sft-dpo-v1", content: "x" }).content === "x");
	assert.ok("error" in mod.parseTrainingExportArgs({ format: "evil", content: "x" }), "白名单外 format 拒");
	assert.ok("error" in mod.parseTrainingExportArgs({ format: "sft-dpo-v1", content: "" }), "空内容拒");
	assert.ok("error" in mod.parseTrainingExportArgs({ format: "sft-dpo-v1", content: "x".repeat(2_000_001) }), "超上限拒");
});

check("★ 导出边界脱敏：明文凭据一律替换，真实正则验证", () => {
	const { redactForExport } = panelDataMod;
	/* 测试样例运行时拼接构造——源码里不落明文凭据字面量 */
	const leak = ["sk-", "abc123XYZdef456"].join("") + " " +
		["ghp_", "ABCDEFGHIJKLMNOPQRSTU"].join("") + " " +
		["AKIA", "IOSFODNN7EXAMPLE"].join("") + " " +
		"password=" + "hunter2222";
	const r = redactForExport(leak);
	assert.ok(r.redacted >= 4, `应替换至少 4 处，实际 ${r.redacted}`);
	assert.ok(!r.content.includes("sk-abc123XYZdef456"), "API key 必须被替换");
	assert.ok(!r.content.includes("ghp_ABCDEFGHIJKLMNOPQRSTU"), "GitHub token 必须被替换");
	assert.ok(!r.content.includes("AKIAIOSFODNN7EXAMPLE"), "AWS key 必须被替换");
	assert.ok(!r.content.includes("hunter2222"), "password 必须被替换");
	const clean = redactForExport("正常轨迹内容 const x = compute(1); read src/main.ts");
	assert.equal(clean.redacted, 0, "正常代码不许误伤");
	assert.equal(clean.content, "正常轨迹内容 const x = compute(1); read src/main.ts");
});

check("★ 面板 JS：订阅信号拉数据 + 导出走主进程裁决 + 请求信封形态", () => {
	const panelHtml = fs.readFileSync(path.join(pilotRoot, "panel.html"), "utf8");
	assert.match(panelHtml, /type: "ready"/, "面板必须先发 ready");
	assert.match(panelHtml, /"trajectory"/, "拉数据走 T1 trajectory");
	assert.match(panelHtml, /"export-training"/, "导出走主进程裁决的 export-training");
	assert.match(panelHtml, /trace-updated/, "订阅 T2 推送信号");
	assert.match(panelHtml, /type: "request"/, "请求信封形态正确");
});

/* ══════════ ⑧ 训练样本组装 + 云端第三层 ══════════ */

const { buildTrainingSamples, samplesToJsonl, normalizeTrainingBaseUrl, parseTrainSubmitArgs, parseTrainStatusArgs, TRAINING_SAMPLE_FORMAT } = panelDataMod;

check("★ buildTrainingSamples：user_message 分组 → SFT；blocked → DPO；无指令跳过", () => {
	const events = [
		{ type: "user_message", at: "t1", detail: "帮我把这个函数改成异步" },
		{ type: "tool", at: "t2", tool: "edit", detail: "edit src/a.ts", status: "ok" },
		{ type: "tool", at: "t3", tool: "bash", detail: "npm test", status: "ok" },
		{ type: "blocked", at: "t4", tool: "bash", detail: "rm -rf /", status: "blocked" },
		{ type: "tool", at: "t5", tool: "read", detail: "read x", status: "ok" },
	];
	const r = buildTrainingSamples(events);
	assert.equal(r.length, 2, "SFT 一条（t2/t3/t5 合并）+ DPO 一条");
	const sft = r.filter((x) => x.kind === "sft");
	const dpo = r.filter((x) => x.kind === "dpo");
	assert.equal(sft.length, 1);
	assert.equal(dpo.length, 1);
	assert.equal(sft[0].instruction, "帮我把这个函数改成异步");
	assert.ok(sft[0].output?.includes("edit src/a.ts") && sft[0].output?.includes("npm test") && sft[0].output?.includes("read x"), "同组成功动作合并进一条 SFT");
	assert.ok(dpo[0].rejected?.includes("rm -rf /"), "被拦动作进 rejected 侧");
	const noInstr = buildTrainingSamples([{ type: "tool", at: "t", tool: "read", detail: "x", status: "ok" }]);
	assert.deepEqual(noInstr, [], "没有用户输入的动作不是监督样本");
});

check("★ samplesToJsonl：format 标记 v2，逐行 JSON", () => {
	const lines = samplesToJsonl([{ kind: "sft", instruction: "a", output: "b", at: "t" }]).trim().split("\n");
	assert.equal(lines.length, 1);
	const row = JSON.parse(lines[0]);
	assert.equal(row.format, TRAINING_SAMPLE_FORMAT);
	assert.equal(row.kind, "sft");
});

check("★ baseUrl 校验：外网强制 https，localhost 放行 http，垃圾形态拒", () => {
	assert.equal(normalizeTrainingBaseUrl("https://api.openai.com/"), "https://api.openai.com");
	assert.equal(normalizeTrainingBaseUrl("http://localhost:8080"), "http://localhost:8080");
	assert.equal(normalizeTrainingBaseUrl("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
	assert.equal(normalizeTrainingBaseUrl("http://evil.example.com"), null, "外网明文 http 必须拒");
	assert.equal(normalizeTrainingBaseUrl("https://host/path/extra"), null, "带路径的端点拒（防 URL 拼接注入）");
	assert.equal(normalizeTrainingBaseUrl(""), null);
});

check("★ train 参数校验：submit 限 2MB / model 形态；status 限 jobId 形态（防路径拼接）", () => {
	assert.ok("error" in parseTrainSubmitArgs({ content: "" }));
	assert.ok("error" in parseTrainSubmitArgs({ content: "x".repeat(2_000_001) }));
	assert.ok("error" in parseTrainSubmitArgs({ content: "x", model: "a b/c" }));
	assert.ok(parseTrainSubmitArgs({ content: "x", model: "gpt-4o-mini" }).content === "x");
	assert.ok("error" in parseTrainStatusArgs({ jobId: "../admin" }), "jobId 带路径必须拒");
	assert.ok(parseTrainStatusArgs({ jobId: "ftjob-Abc123" }).jobId === "ftjob-Abc123");
});

check("main.ts：云端提交前再脱敏 + 密钥不回面板", () => {
	const at = mainCode.indexOf('"train-submit"');
	assert.ok(at > 0, "main.ts 缺 train-submit 分支");
	const block = mainCode.slice(at, mainCode.indexOf('"train-status"', at));
	assert.match(block, /redactForExport/, "云端提交前必须再过一遍脱敏");
	assert.match(block, /Bearer/, "鉴权在主进程");
	const stAt = mainCode.indexOf('"train-status"');
	const stBlock = mainCode.slice(stAt, mainCode.indexOf("panelDataError(parsed.requestId, `未知的", stAt));
	assert.ok(!/apiKey/.test(stBlock.split("return panelDataOk")[1] ?? ""), "train-status 响应不许含 apiKey——面板拿不到凭据");
	assert.match(stBlock, /只挑任务状态字段|fineTunedModel/);
});

check("settings：trainingService 字段在位（baseUrl/apiKey/model）", () => {
	const stSrc = stripComments(fs.readFileSync(path.resolve("electron/core/settings-store.ts"), "utf8"));
	assert.match(stSrc, /trainingService\?: \{/, "trainingService 字段必须在 Settings 接口");
	assert.match(stSrc, /apiKey: string;/, "字段结构：baseUrl/apiKey/model");
});

check("设置页：训练服务配置卡在位（端点/密钥/默认模型）", () => {
	assert.match(settingsCode, /训练服务（OpenAI 兼容）/);
	assert.match(settingsCode, /trainingService/);
});

check("panel.html：拉真实样本 + 提交前确认 + 状态轮询", () => {
	const panelHtml = fs.readFileSync(path.resolve("plugins/training-export/panel.html"), "utf8");
	assert.match(panelHtml, /"training-samples"/, "样本由主进程组装，面板不再自行整理");
	assert.match(panelHtml, /"train-submit"/);
	assert.match(panelHtml, /"train-status"/);
	assert.match(panelHtml, /window\.confirm/, "数据出本机必须面板内二次确认");
});

check("main.ts：export-training 分支固定路径 + 写盘前脱敏", () => {
	const at = mainCode.indexOf('"export-training"');
	assert.ok(at > 0, "main.ts 缺 export-training 分支");
	const block = mainCode.slice(at, mainCode.indexOf("panelDataError(parsed.requestId, `未知的", at));
	assert.match(block, /redactForExport/, "写盘前必须脱敏");
	assert.match(block, /exports/, "落盘目录固定");
	assert.ok(!/args\.path|req\.path/.test(block), "路径不许由面板指定");
});

/* ── 收尾 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
