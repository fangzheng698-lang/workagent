/**
 * 切走就断 / 压缩后续跑 / 窗口自适应：源码形态守卫。
 *
 * 真 Electron 门禁测不到「切走时 dispose 会 abort」——那要同时停住
 * 压缩、bash、重试。这里按错误形态守：判定漏掉任何一种忙态，
 * 或压缩成功后没有续跑，或窗口又写死 128k，守卫必须报红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8");
const provider = fs.readFileSync(path.join(root, "electron/core/custom-provider.ts"), "utf8");
const models = JSON.parse(fs.readFileSync(path.join(root, "config/models.json"), "utf8"));

function sliceFn(src, name) {
  const start = src.indexOf(name);
  assert.notEqual(start, -1, `找不到 ${name}`);
  const brace = src.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数没闭合：${name}`);
}

test("sessionBusy 覆盖压缩、bash、重试，不只看 isStreaming", () => {
  const execFn = sliceFn(runtime, "sessionExecuting(): boolean");
  const busyFn = sliceFn(runtime, "sessionBusy(): boolean");
  const strip = (fn) => fn
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//") && !line.trim().startsWith("/*"))
    .join("\n");
  const exec = strip(execFn);
  const busy = strip(busyFn);
  for (const expr of [
    "this.isStreaming",
    "this.taskLive",
    "this.compacting",
    "session?.isCompacting === true",
    "session?.isBashRunning === true",
    "session?.isRetrying === true",
    "session?.hasPendingBashMessages === true",
  ]) {
    assert.ok(exec.includes(expr), `sessionExecuting 判定漏了 ${expr}`);
  }
  for (const expr of [
    "this.sessionExecuting()",
    "this.pendingApprovals.size > 0",
    "this.pendingSkillDraft != null",
  ]) {
    assert.ok(busy.includes(expr), `sessionBusy 判定漏了 ${expr}`);
  }
  /*
   * 「停在审批卡」不能算「真在跑」：否则新建另一条 runtime 又被拦回只读，
   * 8808a1a 的双会话审批能力会整个退化。这是本次放宽的核心不变量。
   */
  assert.doesNotMatch(exec, /pendingApprovals|pendingSkillDraft/);
});

test("切会话不拆正在跑的运行时", () => {
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const start = main.indexOf("const handlePiStart");
  assert.notEqual(start, -1);
  /*
   * 窗口 4500 → 12000：注释把函数撑长后 4500 截断了 viewedOnly 门禁段
   * （2026-11-14 假红根因）。ADR-0017 后 viewedOnly 段已移除，断言改为
   * 守「进程隔离 + 事件按来源转发」的新形态。
   */
  const body = main.slice(start, start + 12000);
  const code = body
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//") && !line.trim().startsWith("/*"))
    .join("\n");
  assert.match(code, /parkRuntime\(current\)/);
  /* 网关配置变更会拆全部宿主进程，那里必须继续用含审批的完整忙态 */
  assert.match(code, /anyRuntimeBusy\(\)/);
  /* ADR-0018：新建走 createRuntime；不再有 viewedOnly 门禁。复用宿主在 createRuntime 里守。 */
  assert.match(code, /await createRuntime\(/);
  assert.doesNotMatch(code, /viewedOnly: true as const/, "进程隔离后只读门禁必须移除");
  assert.doesNotMatch(code, /current\.dispose\(\)/);
  assert.doesNotMatch(code, /adoptConversation\(/);
  const createAt = code.indexOf("await createRuntime(");
  /* 停放先于创建：切走时当前实例必须先 parkRuntime，不能拆 */
  const parkAt = code.indexOf("parkRuntime(current)");
  assert.ok(parkAt !== -1 && createAt !== -1 && parkAt < createAt, "停放必须发生在新建会话之前");
  const adoptAt = runtime.indexOf("async adoptConversation");
  assert.notEqual(adoptAt, -1);
  const adoptCode = runtime.slice(adoptAt, adoptAt + 1800)
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .join("\n");
  assert.match(adoptCode, /this\.sessionBusy\(\)/);
  assert.doesNotMatch(adoptCode, /this\.session\.isStreaming \|\|/);
});

/**
 * 2026-11-07：42e5d91 用 sessionBusy()（含等审批）拦新建 runtime，
 * 直接把 8808a1a 的「两条会话各自等确认」关掉了。放宽后必须同时守住两头：
 *   · 真在跑 → 仍只读（Script aborted 保护不回退）
 *   · 只等审批 → 允许另一条建 runtime
 */
test("新建 runtime 只被真执行态拦住，等审批不算执行", () => {
  const strip = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  const main = strip(fs.readFileSync(path.join(root, "electron/main.ts"), "utf8"));
  /*
   * ADR-0017：worker 池按进程隔离后，「新建 runtime abort 别人脚本」
   * 的物理前提消失，viewedOnly 门禁移除。这里守两件不变的事：
   *   · pi:prompt 的拦截提示仍按真执行态 / 完整忙态区分文案
   *   · 审批卡（等确认）永远不算「真在跑」—— sessionExecuting 判定不回退
   */
  const prompt = main.slice(main.indexOf('ipcMain.handle("pi:prompt"'), main.indexOf('ipcMain.handle("pi:prompt"') + 900);
  /*
   * ADR-0018：A 在跑不能写成 B 不能发。
   * prompt 只等自己这条的 start，不再扫全局执行态。
   * 网关重建仍用 anyRuntimeBusy（拆进程前必须问），那是另一条路径。
   */
  assert.doesNotMatch(prompt, /anyRuntimeExecuting\(\)/, "prompt 不得扫别的会话");
  assert.doesNotMatch(prompt, /另一条会话还在执行/);
  assert.match(prompt, /pendingStartKey/);
  assert.match(main, /anyRuntimeBusy\(\)/);
  /* sessionExecuting 判定不含审批字段（pi-runtime 侧） */
  const execSrc = strip(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
  const execFn = execSrc.slice(execSrc.indexOf("sessionExecuting(): boolean"));
  const execBody = execFn.slice(0, execFn.indexOf("\n  }") + 4);
  assert.match(execBody, /isStreaming/);
  assert.doesNotMatch(execBody, /pendingApprovals|pendingSkillDraft/, "真执行态不能混入等审批");
  /* 门禁专用钩子：必须只在 E2E 环境下透出 */
  assert.match(main, /"cerebro:e2e-hold-execution"/);
  assert.match(main, /process\.env\.CEREBRO_E2E !== "1"/);
});

test("空闲停放会话超过上限才回收，正在看的和忙的不拆", () => {
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const reap = sliceFn(main, "async function reapIdleHostsOnce()");
  const strip = reap
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .join("\n");
  assert.match(strip, /sessionHosts\.size <= MAX_SESSION_HOSTS/, "未超上限不得回收");
  assert.match(strip, /sessionBusy/, "回收前必须问会话忙不忙");
  assert.match(strip, /rt === runtime/, "正在看的会话不得回收");
  assert.match(strip, /parked\.values\(\)/, "只从停放集合里挑，不碰当前视图");
  assert.match(strip, /\.kill\(\)/, "回收必须拆掉这条会话对象");
  /* 忙态问失败时默认当忙：catch 后不能落到 kill。 */
  assert.match(strip, /catch\s*\{[\s\S]*busy = true/);
  const park = sliceFn(main, "function parkRuntime");
  assert.match(park, /reapIdleHosts\(\)/, "切走停放后要触发回收");
  const createStart = main.indexOf("async function createRuntime");
  assert.notEqual(createStart, -1);
  const create = main.slice(createStart, createStart + 2800);
  assert.match(create, /sharedSessionProc/, "第二条会话必须能复用已有宿主");
  assert.match(create, /shared:\s*reuse/, "复用时不得再 fork");
});

test("一个宿主挂多条会话，drop 不得拆光进程", () => {
  const host = fs.readFileSync(path.join(root, "electron/session-host.ts"), "utf8");
  const strip = host
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .join("\n");
  assert.match(strip, /const sessions = new Map/);
  assert.match(strip, /case "drop"/);
  const dropAt = strip.indexOf('case "drop"');
  const disposeAt = strip.indexOf('case "dispose"');
  assert.ok(dropAt !== -1 && disposeAt !== -1 && dropAt < disposeAt);
  const dropBody = strip.slice(dropAt, disposeAt);
  assert.match(dropBody, /sessions\.delete\(sessionId\)/);
  assert.doesNotMatch(dropBody, /process\.exit/, "drop 一条会话不得退出宿主");
  assert.doesNotMatch(dropBody, /sessions\.clear\(\)/, "drop 不得拆光同进程的其它会话");
  const spawn = fs.readFileSync(path.join(root, "electron/session-spawn.ts"), "utf8");
  assert.match(spawn, /serviceName: "cortex-session-host"/, "进程名不得再按会话 id 变化");
  assert.match(spawn, /sharedExit: true/);
  const proxy = fs.readFileSync(path.join(root, "electron/runtime-proxy.ts"), "utf8");
  const mainSrc = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const park = sliceFn(mainSrc, "function parkRuntime");
  assert.match(park, /setEventSink\(null\)/, "停放必须让代理发 eventSinkOff");
  assert.match(proxy, /eventSinkOff/);
  assert.match(proxy, /eventSinkOn/);
});

test("中止只打当前正在看的会话，历史可按会话只读", () => {
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const abortAt = main.indexOf('ipcMain.handle("pi:abort"');
  assert.notEqual(abortAt, -1);
  const abortBody = main.slice(abortAt, abortAt + 1200);
  assert.match(abortBody, /if \(!runtime\) return/);
  /*
   * ADR-0017：abort 经 callRuntime 转发（宿主 RPC 或原生直调二选一），
   * 断言守「中止确实路由到 runtime.abort」，不再绑字面 `runtime.abort()`。
   */
  assert.match(abortBody, /callRuntime<string\[\]>\(runtime, "abort"\)|runtime\.abort\(\)/);
  assert.match(main, /readConversationHistory\(/);
  assert.match(runtime, /export function readConversationHistory/);
  assert.doesNotMatch(sliceFn(runtime, "export function readConversationHistory"), /SessionManager/);
});

/**
 * 2026-11-10 实测故障：网关把请求收下后既不返回也不断开，SDK 要等
 * 5 分钟 HTTP 空闲超时才断，期间 taskLive 恒 true。用户改模型配置点
 * 「保存并重启」永远被「还有会话在执行」挡住，只能重启整个应用。
 *
 * 修复形态（缺一不可，守卫按形态守）：
 *   1. runtime 有 staleExecuting / abortIfStale（基于事件心跳的僵死判定与自救）
 *   2. 事件出口统一刷新 lastEventAt（构造与 setEventSink 两处都要包）
 *   3. handlePiStart 的网关重建门禁先跑 abortIfStale 再判忙
 */
test("僵死执行有事件心跳判定，网关重建前先自救", () => {
  /* ① 僵死判定与自救方法存在，且判据是事件心跳而不是凭空猜 */
  const staleFn = sliceFn(runtime, "staleExecuting(): boolean");
  assert.match(staleFn, /this\.sessionExecuting\(\)/, "僵死判定必须先确认执行态");
  assert.match(staleFn, /lastEventAt/, "僵死判定必须基于事件心跳 lastEventAt");
  const abortStaleFn = sliceFn(runtime, "async abortIfStale()");
  assert.match(abortStaleFn, /staleExecuting\(\)/);
  assert.match(abortStaleFn, /await this\.abort\(\)/, "自救必须走 abort（清 taskLive + 掐挂起请求）");

  /* ② 事件出口两处都刷新心跳：构造注入与 setEventSink 换出口 */
  const ctorAt = runtime.indexOf("constructor(opts: RuntimeOptions");
  assert.notEqual(ctorAt, -1);
  const ctorBody = runtime.slice(ctorAt, ctorAt + 600);
  assert.match(ctorBody, /lastEventAt = Date\.now\(\)/, "构造注入的 emit 必须包装刷新 lastEventAt");
  const sinkAt = runtime.indexOf("setEventSink(emit");
  assert.notEqual(sinkAt, -1);
  const sinkBody = runtime.slice(sinkAt, sinkAt + 500);
  assert.match(sinkBody, /lastEventAt = Date\.now\(\)/, "setEventSink 换出口也必须保住 lastEventAt 心跳");

  /* ③ 网关重建门禁：先僵死自救，再判忙（ADR-0017 后判定是 async） */
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const start = main.indexOf("const handlePiStart");
  const body = main.slice(start, start + 6000);
  const staleAt = body.indexOf("abortIfStale");
  const busyAt = body.indexOf("await anyRuntimeBusy()");
  assert.ok(staleAt !== -1, "网关重建门禁必须先跑僵死自救");
  assert.ok(busyAt !== -1, "网关重建门禁仍要保留忙态拦截（await 形态）");
  assert.ok(staleAt < busyAt, "自救必须发生在忙态拦截之前");

  /*
   * 2026-11-17：欠费 / Key 无效时 SDK 按间隔重试，taskLive 不掉，
   * 3 分钟心跳自救打不中（重试本身也是事件）。必须另有一条按
   * 「本轮失败原因」放行的路径，并且发生在忙态拦截之前。
   */
  assert.match(runtime, /unusableExecuting\(\): boolean/, "必须能识别网关不可用仍占着执行态");
  assert.match(runtime, /async abortIfUnusable\(\)/, "不可用执行必须能自行中止");
  assert.match(sliceFn(runtime, "unusableExecuting(): boolean"), /402|余额不足/);
  const unusableAt = body.indexOf("abortIfUnusable");
  assert.ok(unusableAt !== -1, "网关重建门禁必须先停掉因欠费/Key 无效空转的会话");
  assert.ok(unusableAt < busyAt, "不可用自救必须发生在忙态拦截之前");
  /* 拦下时必须告诉用户是哪条，否则人在设置页找不到停止按钮 */
  assert.match(body, /busySessions/, "被挡住时必须带回还在执行的会话名");
});

test("设置页换 Key 被挡住时，能就地停掉侧栏里的会话", () => {
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  assert.match(main, /ipcMain\.handle\("pi:abortBusy"/, "必须有停掉全部执行中会话的入口");
  const handler = main.slice(main.indexOf('ipcMain.handle("pi:abortBusy"'), main.indexOf('ipcMain.handle("pi:abortBusy"') + 900);
  assert.match(handler, /sessionExecuting/, "只停执行中的，不能把等人点的审批卡一起清掉");
  assert.match(handler, /parked\.entries\(\)/, "侧栏里停放的会话也要停得到");
  const page = fs.readFileSync(path.join(root, "src/pages/SettingsPage.tsx"), "utf8");
  assert.match(page, /停止执行中的会话/, "设置页必须给出停止入口，不能只在 toast 里指路");
  assert.match(page, /abortBusy/, "停止按钮必须打到停全部执行中会话的入口");
  assert.match(page, /gwKeyVisible/, "API Key 必须能在设置页查看明文");
});

test("侧栏状态是文字，不是只有色点", () => {
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  const code = app
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .join("\n");
  /*
   * f2d73db 把 title 字面量收敛进 rowWaitTitle(id, fallback)：
   * 非活跃会话直接返回「需要确认」/「运行中」，活跃会话走 waitStageLabel。
   * 断言守语义「状态点必须带文字」：函数存在、且四种入口都挂了 title。
   */
  assert.match(code, /rowWaitTitle = \(id: string, fallback: WaitStage\): string =>/);
  assert.match(code, /"需要确认" : "运行中"/);
  assert.equal(code.split("title={rowWaitTitle(").length - 1, 2);
  assert.match(code, /<RunMark \/>/);
});

test("窗口按模型走：端点优先，规格表其次，未知不猜", async () => {
  const flash = models.providers.baizhi.models.find((m) => m.id === "deepseek-flash");
  assert.equal(flash.contextWindow, 1_000_000);
  assert.equal(flash.maxTokens, 384_000);
  assert.doesNotMatch(runtime, /contextWindow:\s*128000/);
  assert.match(runtime, /fetchModelWindow\(/);
  /*
   * 原先断言 `writeBaizhiProvider(` 存在 —— 那守的是「按 providerId 分流」，
   * 而那条分流本身就是 2026-11-10 修的缺陷（改中文标识就 reasoning:false）。
   * 现在统一走 writeCustomProvider，能力由 supportsReasoning(model) 判定。
   */
  assert.match(runtime, /writeCustomProvider\(/);
  /* 只看非注释行：修复说明里就会提到 `providerId === "baizhi"`，那不算违规 */
  const runtimeCode = runtime
    .split("\n")
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join("\n");
  assert.doesNotMatch(runtimeCode, /providerId === "baizhi"/, "不该再按 providerId 字面值分流");
  const { resolveContextWindow, endpointEntryForModel, supportsReasoning, customProviderFile } =
    await import("../electron/core/custom-provider.ts");
  /* 推理能力跟模型走，与 providerId 无关：同一模型换任何标识都必须是 true */
  assert.equal(supportsReasoning("deepseek-flash"), true);
  assert.equal(supportsReasoning("deepseek-reasoner"), true);
  assert.equal(supportsReasoning("glm-5.2"), true);
  assert.equal(supportsReasoning("claude-opus-4-6"), true);
  /* 厂商前缀形式不许把能力判丢 */
  assert.equal(supportsReasoning("vendor/deepseek-flash"), true);
  /* 前缀只认版本分隔符，不能把 chatx / glm-50 这类误判成推理模型 */
  assert.equal(supportsReasoning("deepseek-chatx"), false);
  assert.equal(supportsReasoning("glm-50"), false);
  assert.equal(supportsReasoning("gpt-4o"), false);
  /* 认不出的名字保守为 false，不能凭空宣称支持推理 */
  assert.equal(supportsReasoning("totally-unknown-model"), false);
  assert.equal(supportsReasoning(""), false);
  for (const pid of ["baizhi", "百智", "my-gateway"]) {
    const f = customProviderFile({ baseUrl: "https://example.com/api/openai", apiKey: "sk-x", model: "deepseek-flash", providerId: pid }, null);
    assert.ok(f, `providerId=${pid} 应能生成目录`);
    assert.equal(f.providers[pid].models[0].reasoning, true, `providerId=${pid} 的推理模型不该被降级`);
  }
  const body = {
    data: [
      { id: "vendor/qwen-plus", context_length: 262144, max_output_tokens: 8192 },
      { id: "other", context_length: 32000 },
    ],
  };
  const entry = endpointEntryForModel(body, "qwen-plus");
  const fromEndpoint = resolveContextWindow("qwen-plus", entry);
  assert.equal(fromEndpoint.source, "endpoint");
  assert.equal(fromEndpoint.window, 262144);
  assert.equal(fromEndpoint.maxTokens, 8192);
  const fromCatalog = resolveContextWindow("glm-5.2");
  assert.equal(fromCatalog.source, "catalog");
  assert.equal(fromCatalog.window, 1_000_000);
  assert.equal(resolveContextWindow("claude-opus-4-6").window, 1_000_000);
  assert.equal(resolveContextWindow("claude-sonnet-4-5").window, 200_000);
  assert.equal(resolveContextWindow("claude-sonnet-4-5[1m]").window, 1_000_000);
  assert.equal(resolveContextWindow("grok-4.6").window, 500_000);
  assert.equal(resolveContextWindow("grok-4-fast").window, 2_000_000);
  assert.equal(resolveContextWindow("gemini-2.5-pro").window, 1_048_576);
  assert.equal(resolveContextWindow("gemini-3-flash").window, 1_048_576);
  const unknown = resolveContextWindow("some-private-model");
  assert.equal(unknown.source, "unknown");
  assert.equal(unknown.window, 128_000);
});

/**
 * 源码级接线：忙时只换视图（viewedOnly）不能把「切换成功」报成失败。
 *
 * 2026-11-07 实测：一条会话停在审批卡时 sessionBusy() 为真，
 * pi:start 返回 viewedOnly；旧代码 `return started === true` 把 "view"
 * 变成 false，App 弹「切换失败：未知错误」且不复位移图，
 * 于是「会话需要你的确认」横幅永远不出现（activeConvId 还停在 A）。
 * 断言必须先剥注释，否则注释里写一遍修复说明就会恒真。
 */
test("只读查看算切换成功，且审批横幅的数据源跟着正在看的会话走", () => {
  const strip = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  const hook = fs.readFileSync(path.join(root, "src/usePiRuntime.ts"), "utf8");
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  const hookCode = strip(hook);
  const appCode = strip(app);

  /* ① view 语义必须原样往上返回，不能被 === true 吞掉 */
  assert.match(hookCode, /Promise<boolean \| "view">/);
  assert.doesNotMatch(hookCode, /return started === true/);
  const sw = hookCode.slice(hookCode.indexOf("const switchConversation = useCallback"));
  assert.match(sw.slice(0, 4200), /return started;/);
  assert.match(appCode, /const r = await rt\.switchConversation\(id\)/);
  assert.match(appCode, /r === "view"/);

  /* ② settings 镜像必须就地更新，否则 activeConvId 还指向旧会话 */
  assert.match(sw.slice(0, 4200), /const next = await b\.saveSettings\(\{ conversationId \}\)/);
  assert.match(sw.slice(0, 4200), /if \(next\) setSettings\(next\)/);
  assert.match(appCode, /c\.id === activeConvId \? "selected"/);

  /* ③ 只读视图不能画旧会话的审批卡，且列表要刷新（横幅读 activity） */
  assert.match(sw.slice(0, 4200), /setApprovals\(\[\]\)/);
  assert.match(sw.slice(0, 4200), /if \(viewedOnly\) await refreshList\(\)/);
  assert.match(hookCode, /viewingOnlyRef\.current = true/);
  assert.match(appCode, /conversations\.filter\(\(c\) => rowTone\(c\.id\) === "confirming"\)/);
  assert.match(appCode, /className="confirm-banner"/);
});

test("压缩成功且任务未收尾时会续跑，用户中止和手动压缩不续", () => {
  const fn = sliceFn(runtime, "private async resumeAfterCompaction");
  assert.match(fn, /willRetry/);
  assert.match(fn, /suppressCompactResume/);
  assert.match(fn, /turnAborted/);
  assert.match(fn, /compactResumeCount >= 1/);
  assert.match(fn, /this\.manualCompact/);
  assert.match(runtime, /if \(userAsked\) this\.manualCompact = true/);
  assert.match(fn, /session\.prompt\(/);
  assert.match(runtime, /resumeAfterCompaction\(e\.reason, e\.willRetry === true\)/);
  const prompt = sliceFn(runtime, "async prompt(text: string)");
  assert.match(prompt, /suppressCompactResume = true/);
});
