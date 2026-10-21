/**
 * 真实 Electron 端到端：启动窗口 → preload 注入 → Pi Runtime 启动 → 能力层真实查询。
 *
 * 这是唯一能证明「Pi agent 做底座」真的成立的测试：
 * 前面的 node 侧验证只能证明 SDK 可用，证明不了 IPC / preload / 窗口这一层。
 *
 * 本脚本刻意只断言「能被真实数据证伪」的事：
 *  - 能力层返回值必须与 UI 渲染值一致（不是 UI 自己编的）
 *  - 守卫探测必须真的拦下越界路径
 *  - 设置必须真的落盘并能读回
 *  - 页面里的数字必须来自 snapshot，而不是常量
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const section = (t) => console.log(`\n── ${t} ${"─".repeat(Math.max(0, 46 - t.length))}`);

// Playwright 靠 require("electron") 找可执行文件；本项目装了 Pi SDK 后
// 依赖树里可能有多个 electron 副本，导致它找错。显式指定最稳。
const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");

const RUN_ID = `e2e-${Date.now()}`;

/**
 * ★ 本机环境里 ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node：
 * process.type 变 undefined、require("electron") 返回 npm 包路径字符串，
 * 窗口根本不会创建 —— 症状是 Playwright 报 "Process failed to launch!"。
 *
 * ⚠️ 千万不要写成 `{...process.env, ...(delete process.env.X, {})}`：
 * 对象字面量会先展开 process.env（此时键还在），再求值 delete，
 * 结果复制出来的对象里该键依然存在。必须复制后显式删。
 */
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  // --enable-logging：Playwright 要靠 stderr 里的调试端口握手。
  // 不加时偶发 "Process failed to launch!"（进程其实起来了，握不上手）。
  args: [path.resolve("."), "--enable-logging"],
  env: {
    ...cleanEnv,
    // 受限宿主里 Chromium 子进程沙箱 init 失败 → 必须禁用
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    // 单实例锁依赖 SingletonLock，创建失败会直接退出
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
  },
  timeout: 120000,
});

// 捕获主进程输出：窗口没出现时，答案一定在这里
const mainLog = [];
app.process().stdout?.on("data", (d) => {
  mainLog.push(String(d));
  process.stdout.write(`[main:out] ${d}`);
});
app.process().stderr?.on("data", (d) => {
  const line = String(d);
  mainLog.push(line);
  if (/sandbox initialization|Failed to initialize sandbox|GPU process|Network service|Singleton/.test(line)) return;
  process.stdout.write(`[main:err] ${line}`);
});

const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1500);

// 收集 renderer 侧报错 —— UI 静默降级时只能靠这里发现
const pageErrors = [];
win.on("pageerror", (e) => pageErrors.push(String(e)));
win.on("console", (m) => {
  if (m.type() === "error") pageErrors.push(m.text());
});

section("preload 注入");
const bridge = await win.evaluate(() => ({
  hasBridge: typeof window.cerebro === "object" && window.cerebro !== null,
  keys: typeof window.cerebro === "object" && window.cerebro ? Object.keys(window.cerebro) : [],
}));
check("preload 注入了 window.cerebro", bridge.hasBridge);
const need = ["start", "prompt", "onEvent", "snapshot", "models", "conversations",
  "setTools", "applyPreset", "readFile", "guardProbe", "trace", "settings", "saveSettings", "navigate"];
const missing = need.filter((k) => !bridge.keys.includes(k));
check("桥接接口齐全（能力层全暴露）", missing.length === 0, missing.length ? `缺 ${missing.join(",")}` : `${bridge.keys.length} 个方法`);

section("身份与环境");
const identity = await win.evaluate(() => window.cerebro.identity());
check("读到租户身份", Boolean(identity?.tenantId), identity?.tenantId);
check("会话 ID 来自环境注入", identity?.conversationId === RUN_ID, identity?.conversationId);
const envInfo = await win.evaluate(() => window.cerebro.env());
check("env 返回真实 Electron 版本", Boolean(envInfo?.electron), `electron ${envInfo?.electron} / node ${envInfo?.node}`);

section("设置持久化");
const s0 = await win.evaluate(() => window.cerebro.settings());
// 注意：settings.tenantId 默认是空串 —— 它是「覆盖项」，空表示跟随环境注入。
// 断言它非空会误判，必须断言结构与真实内容。
check("设置可读（结构完整）",
  Boolean(s0) && ["partial", "full"].includes(s0?.trust) && Array.isArray(s0?.agents) && Boolean(s0?.ui),
  `trust=${s0?.trust} agents=${s0?.agents?.length} ui=${s0?.ui ? "有" : "缺"}`);
check("内置智能体配置存在", (s0?.agents?.length ?? 0) >= 2, (s0?.agents ?? []).map((a) => a.name).join("/"));
const s1 = await win.evaluate(() => window.cerebro.saveSettings({ trust: "full" }));
check("设置写入返回新值", s1?.trust === "full", s1?.trust);
const s2 = await win.evaluate(() => window.cerebro.settings());
check("设置能读回（真落盘）", s2?.trust === "full", `回读 ${s2?.trust}`);
await win.evaluate(() => window.cerebro.saveSettings({ trust: "partial" }));

section("Pi Runtime 启动");
const started = await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "e2e-run", trust: "partial" }));
check("Pi Runtime 启动成功", started?.ok === true, started?.ok ? started.workspace : started?.error);
if (started?.ok) {
  check("工作区落在 CerebroWorkspace 下", started.workspace.includes("CerebroWorkspace"), started.workspace);
  check("工作区目录真实存在", fs.existsSync(started.workspace));
}

await win.waitForTimeout(600);
const header = await win.locator(".topbar").innerText();
check("顶栏显示已连接", header.includes("Pi 已连接"), header.replace(/\n/g, " ").slice(0, 60));

section("能力层快照（真实 SDK 查询）");
const snap = await win.evaluate(() => window.cerebro.snapshot());
check("snapshot 非空", Boolean(snap));
if (snap) {
  check("snapshot 带会话 id", Boolean(snap.session?.id), snap.session?.id);
  check("snapshot 工作区与启动结果一致", snap.workspace === started?.workspace, snap.workspace);
  check("工具表非空", (snap.tools?.length ?? 0) > 0, `${snap.tools?.length} 个工具`);
  const bash = (snap.tools ?? []).find((t) => t.name === "bash");
  check("bash 标记为未隔离", bash ? bash.isolated === false : false, bash ? `isolated=${bash.isolated}` : "缺 bash");
  const isolatedCount = (snap.tools ?? []).filter((t) => t.isolated).length;
  check("存在受路径约束的工具", isolatedCount > 0, `${isolatedCount} 个受约束`);
  check("模型信息有 provider", Boolean(snap.model?.provider), `${snap.model?.provider}/${snap.model?.id}`);
  check("网关配置已解析", snap.gateway !== null, snap.gateway ? `${snap.gateway.providerId}/${snap.gateway.model}` : "未配置");
  check("persona 字段存在", typeof snap.persona === "string", `${snap.persona.length} 字符`);
  check("trace 落盘位置已确定", Boolean(snap.trace?.file), snap.trace?.file);
  check("stats 结构完整", snap.stats !== null && typeof snap.stats?.toolCalls === "number");
}

section("模型与会话列表");
const models = await win.evaluate(() => window.cerebro.models());
check("models 返回数组", Array.isArray(models), `${models?.length} 个 model`);
const convs = await win.evaluate(() => window.cerebro.conversations());
check("conversations 返回数组", Array.isArray(convs), `${convs?.length} 个会话`);
check("当前会话在列表中且标记 active", (convs ?? []).some((c) => c.active), (convs ?? []).find((c) => c.active)?.id);

section("工具开关真实生效");
const before = (snap?.tools ?? []).filter((t) => t.active).map((t) => t.name);
const keep = before.filter((n) => n !== "grep");
const setRes = await win.evaluate((names) => window.cerebro.setTools(names), keep);
check("setTools 返回 ok", setRes?.ok === true, setRes?.ok ? `${setRes.active.length} 个生效` : setRes?.error);
const snap2 = await win.evaluate(() => window.cerebro.snapshot());
const grepNow = (snap2?.tools ?? []).find((t) => t.name === "grep");
check("被关闭的工具不再 active", grepNow ? grepNow.active === false : false, `grep.active=${grepNow?.active}`);
const restore = await win.evaluate((names) => window.cerebro.setTools(names), before);
check("工具集可还原", restore?.ok === true, `${restore?.active?.length}`);

section("会话树 fork 点");
const forks = await win.evaluate(() => window.cerebro.forkPoints());
check("forkPoints 返回数组（空会话应为空）", Array.isArray(forks), `${forks?.length} 个`);
const navRes = await win.evaluate(() => window.cerebro.navigate("nonexistent-entry"));
check("navigate 对非法 entryId 明确报错而非静默", navRes?.ok === false && Boolean(navRes?.error), navRes?.error?.slice(0, 40));

section("路径守卫自检（真实执行，不是文案）");
const probes = await win.evaluate(() => window.cerebro.guardProbe());
check("guardProbe 返回结果", Array.isArray(probes) && probes.length > 0, `${probes?.length} 条`);
const escape = (probes ?? []).find((p) => p.kind === "block");
check("越界路径被判定为 block", Boolean(escape), escape ? `${escape.tool} ${escape.input} → ${escape.reason?.slice(0, 30)}` : "无 block 结果");
const inside = (probes ?? []).find((p) => p.kind === "pass");
check("会话内路径被放行", Boolean(inside), inside ? `${inside.tool} ${inside.input}` : "无 pass 结果");

section("工作区文件读取（走守卫）");
// ★ 空目录上一句「filetree ok」什么都不证明 —— 必须先放真实文件进去。
// 用主进程侧写盘（Node fs），完全绕过应用逻辑，确保被测的是读取链路本身。
const probeWs = started?.ok ? started.workspace : "";
const probeFile = path.join(probeWs, "e2e-probe.md");
if (probeWs) fs.writeFileSync(probeFile, `# e2e probe\n\nwritten at ${new Date().toISOString()}\n`);
const tree = await win.evaluate(() => window.cerebro.filetree());
check("能读会话目录文件树", tree?.ok === true, tree?.ok ? `${tree.tree.length} 个顶层节点` : tree?.error);
check("真实落盘的文件出现在文件树中",
  (tree?.ok === true) && tree.tree.some((n) => n.name === "e2e-probe.md"),
  (tree?.tree ?? []).map((n) => n.name).join(",") || "空");
const readOk = await win.evaluate(() => window.cerebro.readFile("e2e-probe.md"));
check("能读回刚写入的文件内容",
  readOk?.ok === true && readOk.content.includes("e2e probe"),
  readOk?.ok ? `${readOk.size} B` : readOk?.error);
const escapeRead = await win.evaluate(() => window.cerebro.readFile("../../../../etc/hosts"));
check("越界读取被拒绝", escapeRead?.ok === false, escapeRead?.ok === false ? escapeRead.error.slice(0, 50) : "居然读到了");

section("trace 落盘");
// ★ 空 trace 上断言 Array.isArray 恒真，什么都不证明。必须先产生一条真实记录。
// prompt() 的第一件事就是 appendTrace(type:"prompt")，然后才调模型 ——
// 即使随后网络失败，这条记录也已经落盘，所以它是稳定可测的写入源。
const promptRes = await win.evaluate(async () => {
  const p = window.cerebro.prompt("e2e trace probe");
  // 不等模型返回：只要 trace 写进去就够，网络慢也不该拖垮门禁
  const raced = await Promise.race([
    p.then(() => "done").catch((e) => `err:${String(e).slice(0, 60)}`),
    new Promise((r) => setTimeout(() => r("timeout"), 15000)),
  ]);
  return raced;
});
await win.waitForTimeout(500);
const trace = await win.evaluate(() => window.cerebro.trace(50));
check("trace 有真实记录", Array.isArray(trace) && trace.length > 0,
  `${trace?.length} 条（prompt: ${promptRes}）`);
check("trace 记录带租户与会话归属",
  (trace ?? []).every((r) => r.tenantId === "tenant-east-gov" && Boolean(r.conversationId)),
  (trace ?? [])[0] ? `${(trace ?? [])[0].tenantId}/${(trace ?? [])[0].conversationId}` : "");
check("trace 记录含 prompt 类型（不是伪造的 tool 记录）",
  (trace ?? []).some((r) => r.type === "prompt" && String(r.message ?? "").includes("e2e trace probe")),
  (trace ?? []).map((r) => r.type).join(","));
const traceFile = probeWs ? path.join(probeWs, ".cerebro", "trace.jsonl") : "";
const traceFileExists = traceFile ? fs.existsSync(traceFile) : false;
check("trace 文件真实存在于会话目录", traceFileExists, traceFile);
if (traceFileExists) {
  const raw = fs.readFileSync(traceFile, "utf-8").split("\n").filter(Boolean);
  check("trace 文件是合法 JSONL", raw.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }),
    `${raw.length} 行`);
}

section("智能体配置真实应用");
const preset = {
  id: "e2e-preset", name: "E2E 只读", desc: "e2e", tools: keep.length ? keep : before,
  trust: "partial", persona: "你只做只读分析。", builtIn: false, tone: "blue",
};
const applied = await win.evaluate((p) => window.cerebro.applyPreset(p), preset);
check("applyPreset 返回实际生效的工具集", applied?.ok === true, applied?.ok ? `${applied.activeTools.length} 个` : applied?.error);
check("applyPreset 回传 persona", applied?.persona === preset.persona);
const snap3 = await win.evaluate(() => window.cerebro.snapshot());
check("snapshot 反映新 persona", snap3?.persona === preset.persona, `${snap3?.persona.length} 字符`);

section("UI 与能力层一致性");
const uiToolRows = await win.evaluate(() => {
  const el = [...document.querySelectorAll("[data-nav]")].find((e) => e.getAttribute("data-nav") === "tools");
  el?.click();
  return new Promise((r) => setTimeout(() => r(document.querySelectorAll("[data-page='tools'] .tool-card").length), 500));
});
check("工具页渲染条目数 = 能力层工具数（真实驱动）",
  uiToolRows === (snap3?.tools?.length ?? -1),
  `UI ${uiToolRows} / 快照 ${snap3?.tools?.length}`);

section("无静默报错");
const realErrors = pageErrors.filter((e) => !/ResizeObserver|Autofill|DevTools/i.test(e));
check("renderer 无未捕获错误", realErrors.length === 0, realErrors.slice(0, 3).join(" | "));

// 截图存档：视觉回归的人工入口
const shotDir = path.join(os.homedir(), "Desktop", "cerebro-desktop", ".e2e-shots");
fs.mkdirSync(shotDir, { recursive: true });
await win.screenshot({ path: path.join(shotDir, `home-${RUN_ID}.png`) });
for (const [nav, label] of [["agents", "智能体"], ["tree", "会话树"], ["tasks", "任务中心"], ["tools", "工具箱"], ["workspace", "工作区"], ["settings", "设置"]]) {
  const clicked = await win.evaluate((n) => {
    const el = [...document.querySelectorAll("[data-nav]")].find((e) => e.getAttribute("data-nav") === n);
    if (!el) return false;
    el.click();
    return true;
  }, nav);
  if (!clicked) { check(`导航可达：${label}`, false, "找不到 data-nav"); continue; }
  await win.waitForTimeout(450);
  const body = await win.locator(".main-pane, .page, body").first().innerText();
  const empty = /暂无|没有|空|未/.test(body);
  check(`页面可达：${label}`, body.length > 80, `${body.length} 字符${empty ? "（含空态说明）" : ""}`);
  await win.screenshot({ path: path.join(shotDir, `${nav}-${RUN_ID}.png`) });
}

await app.close();
console.log(`\n截图存档：${shotDir}`);
console.log(fails === 0 ? "Electron 端到端通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
