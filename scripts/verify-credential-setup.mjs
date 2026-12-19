/**
 * 凭据诊断 + 首次运行向导门禁。
 *
 * ## 为什么分三段
 *
 * **A 段（纯逻辑）**：`credential-status.ts` 的判定表。这是整个功能的
 * 大脑 —— "缺哪一项""能不能弹""探测失败怎么解释"全在这儿。
 * 它出错的表现是**用户被拦在门外却不知道该改什么**，靠点界面很难发现，
 * 所以要把每条分支都跑一遍。
 *
 * **B 段（来源链）**：三层来源（设置 / 环境变量 / .env.local）的逐字段
 * 取值与混合来源判定。这里错了的症状是"明明配了却还弹向导"，
 * 或者更糟："显示已配置，但实际用的是另一把 key"。
 *
 * **C 段（接线）**：源码级断言 —— IPC 真的注册了、preload 真的暴露了、
 * 向导真的挂在账户门之后。这类"写了但没接上"只能读源码证明。
 *
 * 端到端（真起 Electron 看向导出来）由 `verify-credential-e2e.mjs` 负责，
 * 因为它要给 3 分钟以上的冷启动留时间，不该拖慢常规门禁。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/*
 * 打包产物必须落在**仓库内**，不能放 os.tmpdir()。
 *
 * 原因：`credential-state.ts` 会 import react，即使标了 --external，
 * 运行时仍要从该文件所在目录向上找 node_modules。/tmp 下没有 node_modules，
 * 于是 ERR_MODULE_NOT_FOUND —— 这与被测代码无关，纯属路径问题。
 * 放 `node_modules/.cache/` 下既能被 gitignore 覆盖，又能正常解析依赖。
 */
const tmpDir = path.resolve("node_modules/.cache/cortex-cred");
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
function bundle(entry, outName, external = []) {
  const out = path.join(tmpDir, outName);
  const args = [path.resolve(entry), "--format=esm", "--platform=node", `--outfile=${out}`, "--bundle"];
  for (const e of external) args.push(`--external:${e}`);
  execFileSync(esbuildBin, args, { stdio: "pipe" });
  return pathToFileURL(out).href;
}

const cred = await import(bundle("electron/core/credential-status.ts", "cred.mjs"));
const {
  judgeConfigured, judgeProbe, shouldShowSetup, canLeaveSetup, resolveParts,
  isLocalEndpoint,
} = cred;

/*
 * 渲染层的共享状态也打包进来测纯函数部分。
 *
 * `credential-state.ts` 里只有 `isUnconfigured` 是纯的（其余要 window.cerebro），
 * 但它恰恰是"跳过之后还提不提醒"的判据 —— 值得单独断言。
 * 用 esbuild 打包时把 react 当成外部依赖，避免把整棵 React 拉进来。
 */
const stateMod = await import(
  bundle("src/credential-state.ts", "credstate.mjs", ["react"])
);
const { isUnconfigured } = stateMod;

const FULL = {
  baseUrl: "https://gw.example.com/v1",
  apiKey: "sk-placeholder0000000000000005",
  model: "deepseek-v4-flash",
  providerId: "baizhi",
};

/* ══════════════════════════════════════════════════════════
 * A. 判定表
 * ══════════════════════════════════════════════════════════ */
console.log("── A. 未探测前的判定 ──");

{
  const all = Object.fromEntries([["settings", null], ["env", null], ["fileEnv", null]]);
  const { status } = judgeConfigured(all);
  check("三层全空 → no-gateway", status.kind === "no-gateway", status.kind);
  check("no-gateway 时弹向导", shouldShowSetup(status) === true);
  check("no-gateway 时不能放行", canLeaveSetup(status) === false);
}
{
  const { status } = judgeConfigured({ settings: FULL });
  check("四项齐全 → ok", status.kind === "ok", status.kind);
  check("ok 时不弹向导", shouldShowSetup(status) === false);
  check("ok 时允许放行", canLeaveSetup(status) === true);
}
{
  /* 每个必填项的缺失都必须被点名 */
  const labels = { baseUrl: "接口地址", apiKey: "API Key", model: "模型 ID", providerId: "Provider 标识" };
  for (const field of ["baseUrl", "apiKey", "model", "providerId"]) {
    const partial = { ...FULL };
    delete partial[field];
    const { status } = judgeConfigured({ settings: partial });
    check(`缺 ${field} → partial-gateway`, status.kind === "partial-gateway", status.kind);
    if (status.kind === "partial-gateway") {
      check(`缺 ${field} 时 missing 精确包含它`, status.missing.length === 1 && status.missing[0] === field,
        JSON.stringify(status.missing));
      check(`缺 ${field} 时文案点名「${labels[field]}」`, status.message.includes(labels[field]), status.message);
      check("partial 时弹向导", shouldShowSetup(status) === true);
    }
  }
}
{
  /* 只填了空白也算没填 */
  const { status } = judgeConfigured({
    settings: { baseUrl: "   ", apiKey: "\t", model: " ", providerId: "" },
  });
  check("全空白 → 视为 no-gateway（不是 partial）", status.kind === "no-gateway", status.kind);
}

console.log("── A2. 探测结果的翻译 ──");

{
  const cases = [
    [401, "rejected", "replace-key"],
    [403, "rejected", "replace-key"],
    [402, "rejected", "top-up"],
    [429, "rejected", "replace-key"],
    [400, "unreachable", "check-url"],
    [422, "unreachable", "check-url"],
    [500, "rejected", "replace-key"],
    [undefined, "unreachable", "check-url"],
  ];
  for (const [code, kind, action] of cases) {
    const s = judgeProbe({ ok: false, httpStatus: code, detail: `HTTP ${code}` });
    check(`HTTP ${code ?? "(无)"} → ${kind}/${action}`, s.kind === kind && s.action === action,
      `${s.kind}/${s.action}`);
  }
  const ok = judgeProbe({ ok: true });
  check("探测成功 → ok", ok.kind === "ok");

  /* 402 的措辞必须指向"充值"而不是"换 key" —— 这两件事完全不同 */
  const quota = judgeProbe({ ok: false, httpStatus: 402 });
  check("402 文案说额度（不是 key 无效）", /额度/.test(quota.message), quota.message);
  const unauthorized = judgeProbe({ ok: false, httpStatus: 401 });
  check("401 文案说 Key（不是额度）", /Key/i.test(unauthorized.message), unauthorized.message);

  /* 原样带出网关原文，不吞掉 */
  const withDetail = judgeProbe({ ok: false, httpStatus: 401, detail: "invalid api key" });
  check("detail 原样带出", withDetail.detail === "invalid api key");
  check("httpStatus 原样带出", withDetail.httpStatus === 401);
}

console.log("── A3. 弹窗判定的保守性 ──");

{
  /* 网络/key 问题不该弹向导 —— 配置在，弹表单会让人以为要重填 */
  for (const s of [
    judgeProbe({ ok: false, httpStatus: 401 }),
    judgeProbe({ ok: false, httpStatus: 402 }),
    judgeProbe({ ok: false, httpStatus: undefined }),
  ]) {
    check(`${s.kind} 不弹向导`, shouldShowSetup(s) === false);
  }
}

/* ══════════════════════════════════════════════════════════
 * B. 来源链
 * ══════════════════════════════════════════════════════════ */
console.log("── B. 三层来源的逐字段取值 ──");

{
  /* 优先级：settings > env > env-local */
  const r = resolveParts({
    settings: { baseUrl: "https://settings", apiKey: "", model: "", providerId: "" },
    env: { baseUrl: "https://env", apiKey: "sk-env" },
    fileEnv: { model: "m-file", providerId: "p-file" },
  });
  check("baseUrl 取 settings（优先级最高）", r.values.baseUrl === "https://settings");
  check("apiKey 取 env（settings 为空时下探）", r.values.apiKey === "sk-env");
  check("model 取 env-local（前两层为空时下探）", r.values.model === "m-file");
  check("来源逐字段记录正确", r.sources.baseUrl === "settings" && r.sources.apiKey === "env" && r.sources.model === "env-local");
  check("混合来源被标记", r.mixed === true);
}
{
  /* 单一来源时不算混合 */
  const r = resolveParts({ settings: FULL, env: null, fileEnv: null });
  check("单一来源不计为混合", r.mixed === false);
}
{
  /* 未配置项的来源为 null，不能是空字符串的来源 */
  const r = resolveParts({ settings: { baseUrl: "https://x" } });
  check("未配置字段来源为 null", r.sources.apiKey === null && r.sources.model === null);
}

console.log("── B2. 只配 .env.local 也算已配置（否则每次启动都弹向导）──");

{
  const { status, resolved } = judgeConfigured({ fileEnv: FULL });
  check(".env.local 齐全 → ok", status.kind === "ok", status.kind);
  check("来源标为 env-local", resolved.sources.apiKey === "env-local");
  check("此时不弹向导", shouldShowSetup(status) === false);
}

/* ══════════════════════════════════════════════════════════
 * C. 接线（源码级）
 * ══════════════════════════════════════════════════════════ */
console.log("── C. 主进程 / preload / 渲染层的接线 ──");

{
  const main = fs.readFileSync(path.resolve("electron/main.ts"), "utf-8");
  check("注册了 cerebro:credentials:status", main.includes('"cerebro:credentials:status"'));
  check("引入了 judgeConfigured", main.includes("judgeConfigured"));
  check("引入了 judgeProbe", main.includes("judgeProbe"));
  check("读 .env.local（不只读 settings）", main.includes("readEnvLocalFrom"));
  check("key 只回前 6 位（不泄露全文）", /slice\(0,\s*6\)/.test(main));

  const preload = fs.readFileSync(path.resolve("electron/preload.ts"), "utf-8");
  check("preload 暴露 credentialStatus", preload.includes("credentialStatus:"));

  const bridge = fs.readFileSync(path.resolve("src/bridge.ts"), "utf-8");
  check("bridge 声明了 credentialStatus", bridge.includes("credentialStatus(opts?"));
  check("bridge 声明了 CredentialReport", bridge.includes("interface CredentialReport"));

  const gate = fs.readFileSync(path.resolve("src/LoginGate.tsx"), "utf-8");
  check("LoginGate 引入了 CredentialSetup", gate.includes("CredentialSetup"));
  check("CredentialGate 包在账户门之后", /accountOpen/.test(gate) && /<CredentialGate>/.test(gate));
  check("跳过用 sessionStorage（本次运行不重复打断）", gate.includes("sessionStorage"));
  /* 账户门必须先于凭据门：断言 CredentialGate 出现在 accountOpen 判断之后 */
  const iAccount = gate.indexOf("const accountOpen");
  const iCred = gate.indexOf("<CredentialGate>");
  check("账户门先于凭据门", iAccount > 0 && iCred > iAccount, `account@${iAccount} cred@${iCred}`);

  const setup = fs.readFileSync(path.resolve("src/CredentialSetup.tsx"), "utf-8");
  check("向导有测试连接（先测后存）", setup.includes("testGateway"));
  check("向导有跳过出口", setup.includes("onSkip"));
  check("缺项在界面上被点名", setup.includes("missing.includes"));

  /* 渲染层的判定规则必须与主进程一致 —— 两处各写一份就得靠门禁防漂移 */
  /*
   * 渲染层复述的规则已从「就地判 kind」抽成共享的 `isUnconfigured()`，
   * 所以这里断言它用的是那个函数，而不是又写了一份 kind 比较。
   */
  check("渲染层用共享的 isUnconfigured 判据", gate.includes("isUnconfigured"));
  check("渲染层导入了共享 store", gate.includes("credential-state"));
  const ms = fs.readFileSync(path.resolve("electron/core/credential-status.ts"), "utf-8");
  check("主进程 shouldShowSetup 与渲染层规则一致",
    /no-gateway"\s*\|\|\s*status\.kind === "partial-gateway"/.test(ms));
}

/* ══════════════════════════════════════════════════════════
 * D. 跳过之后不能"静默"（这是本次补的缺口）
 * ══════════════════════════════════════════════════════════ */
console.log("── D. 跳过向导后的提醒链路 ──");

{
  /*
   * `isUnconfigured` 必须只认两种"肯定没配"。
   *
   * 如果把 rejected/unreachable 也算进来，跳过之后会一直挂一条
   * "还没有可用的模型"——但配置其实在，用户会去重填一遍，反而更乱。
   */
  const mk = (kind) => ({ kind });
  check("no-gateway 算未配置", isUnconfigured(mk("no-gateway")) === true);
  check("partial-gateway 算未配置", isUnconfigured(mk("partial-gateway")) === true);
  check("rejected 不算未配置", isUnconfigured(mk("rejected")) === false);
  check("unreachable 不算未配置", isUnconfigured(mk("unreachable")) === false);
  check("ok 不算未配置", isUnconfigured(mk("ok")) === false);
  check("null（还没查到）不算未配置", isUnconfigured(null) === false);
  check("undefined 不算未配置", isUnconfigured(undefined) === false);

  /* 与主进程的弹窗判据必须一致 —— 两处各写一份就得靠门禁防漂移 */
  const gateOpens = (kind) => shouldShowSetup(mk(kind)) || kind === "partial-gateway";
  for (const kind of ["no-gateway", "partial-gateway", "rejected", "unreachable", "ok"]) {
    /* shouldShowSetup 已覆盖 no-gateway/partial；这里断言渲染层口径与之一致 */
    const mainSays = kind === "no-gateway" || kind === "partial-gateway";
    check(`isUnconfigured(${kind}) 与主进程 shouldShowSetup 同口径`,
      isUnconfigured(mk(kind)) === mainSays);
  }
}

{
  const app = fs.readFileSync(path.resolve("src/App.tsx"), "utf-8");
  /*
   * 断言「真的渲染」而不是「出现了这串字符」。
   *
   * 第一版只查 `app.includes("<CredentialBanner")`，结果把
   * `{false && <CredentialBanner` 这种注入了 kill switch 的写法判成绿 ——
   * 变异测试才发现。现在要求它出现在 JSX 的顶层位置（行首缩进 + 紧跟 />），
   * 且同一处不能有 `&&` / `{false` 之类的前置条件。
   */
  const bannerLines = app.split("\n").filter((l) => l.includes("<CredentialBanner"));
  const reallyRendered = bannerLines.some(
    (l) => !/&&|\{false|\?\s*null/.test(l) && /^\s*<CredentialBanner/.test(l),
  );
  check("App 真的渲染了 CredentialBanner（无 kill switch）", reallyRendered,
    bannerLines.map((l) => l.trim()).join(" | "));
  check("横幅有「去配置」入口", app.includes("去配置"));
  check("横幅指到设置页的模型 tab", /onOpenSettings\?\.?\(?"模型"\)|onOpenSettings\(\s*"模型"\s*\)/.test(app)
    || app.includes('setSettingsTab(tab); setPage("设置")'));
  check("横幅可关闭（本次运行不再提示）", app.includes("model-banner-close"));
  check("横幅有 role=status（无障碍播报）", app.includes('role="status"'));
  /* 同时信 store 和 runtime 两个信号 */
  check("横幅叠加了 runtime 的 hasAuth 信号", app.includes("hasAuth === false"));
  /* 不能因为启动瞬间的假未就绪就闪提示 */
  check("runtime 判定以 ready 为前提", /snapshot\?\.ready === true/.test(app));

  const gate = fs.readFileSync(path.resolve("src/LoginGate.tsx"), "utf-8");
  check("门用共享 store 而不是自己问一次", gate.includes("useCredentialState"));
  /* 用字面匹配而不是正则：这段代码里含 { } < >，多层转义太容易写错 */
  check("跳过时门放行、由横幅接管", gate.includes("if (cred.skipped) return <>{children}</>;"));

  const css = fs.readFileSync(path.resolve("src/styles.css"), "utf-8");
  /*
   * 2026-11-16：整宽文档流会把首页内容下推、并盖住红绿灯。
   * 现为右上角单行浮层。仍须低于审批横幅（z-index 8），且按钮可点（no-drag）。
   */
  const bannerCss = css.match(/\.model-banner\s*\{[^}]*\}/)?.[0] ?? "";
  check("横幅是右上角浮层、不进文档流",
    /position:\s*absolute/.test(bannerCss) && /z-index:\s*6/.test(bannerCss));
  check("横幅低于审批横幅，且按钮可点",
    /\.model-banner[^{]*\{[^}]*-webkit-app-region:\s*no-drag/.test(css));
  check("横幅两种色彩状态都有", /\.model-banner\.warn/.test(css) && /\.model-banner\.danger/.test(css));
}

/* ══════════════════════════════════════════════════════════
 * E. 本地端点不能被当成"配错了"
 * ══════════════════════════════════════════════════════════ */
console.log("── E. 本地端点（Ollama / LM Studio）──");

{
  /*
   * 这一段的依据是实测，不是推断（2026-11-12 本机 Ollama）：
   *   Bearer ollama → 200；不带 Authorization → 200。
   * 本地推理服务不校验 key，所以"没填真 key"不是错误。
   */
  const local = [
    "http://127.0.0.1:11434/v1",
    "http://localhost:1234/v1",
    "http://[::1]:8000/v1",
    "http://host.docker.internal:11434/v1",
    "https://127.0.0.1/v1",
  ];
  for (const u of local) {
    check(`认得本地端点 ${u}`, isLocalEndpoint(u) === true);
  }
  const remote = [
    "https://api.openai.com/v1",
    "https://your-gateway.example.com/api/openai",
    "https://192.168.1.10:8080/v1",
    /* 127 开头但不是回环写法（域名）—— 不该误判 */
    "https://127.example.com/v1",
    "",
    "not-a-url",
  ];
  for (const u of remote) {
    check(`不把 ${u || "(空)"} 当本地端点`, isLocalEndpoint(u) === false);
  }

  /* 渲染层也有一份同口径实现，必须行为一致 */
  const setup = fs.readFileSync(path.resolve("src/CredentialSetup.tsx"), "utf-8");
  check("向导里有前端侧的本地判定", setup.includes("function looksLocal"));
  check("本地端点提示是「填占位值」而不是「可留空」",
    setup.includes("随便填一个占位值"), 
    /* 说"可留空"会是错的：架构不支持空 key */);
  check("向导提示不给假的「留空也能用」承诺", !/本地模型[^"]*留空/.test(setup));

  const main = fs.readFileSync(path.resolve("electron/main.ts"), "utf-8");
  check("IPC 回传 isLocal", main.includes("isLocal: isLocalEndpoint"));
}

/* ══════════════════════════════════════════════════════════
 * F. 发送前置闸的判定（不能一刀切拦本地用户）
 * ══════════════════════════════════════════════════════════ */
console.log("── F. 发送前置闸 ──");

{
  const chat = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf-8");
  check("send() 里有凭据前置闸", chat.includes("credBlocked"));
  check("闸门以 ready 为前提（避免启动瞬间误拦）", /rt\.snapshot\?\.ready === true/.test(chat));
  check("闸门同时要求 hasAuth === false", chat.includes("hasAuth === false"));
  check("闸门只认 no-gateway / partial 两种", 
    chat.includes('cred.status?.kind === "no-gateway"') && chat.includes('cred.status?.kind === "partial-gateway"'));
  /* 关键：rejected / unreachable 不能进闸 —— 那会把网络问题误判成"没配置" */
  check("rejected 与 unreachable 不进闸",
    !/cred\.status\?\.kind === "rejected"\s*\|\|/.test(chat));
  check("拦住时保留输入（不清 prompt）",
    /还没有可用的模型[\s\S]{0,120}return;/.test(chat));
  /*
   * 位置断言要看**使用点**，不是定义点。
   *
   * `credBlocked` 是组件级变量，声明在 send() 之前（这是对的 ——
   * 每次 render 算一次，而不是每次发送算一次）。所以要用
   * `if (credBlocked)` 那处判断，它在 "conn 检查" 与 "清空输入" 之间。
   */
  const iConn = chat.indexOf('if (rt.conn !== "ready")');
  const iUse = chat.indexOf("if (credBlocked)");
  check("闸门位于 conn 检查之后", iConn > 0 && iUse > iConn, `conn@${iConn} use@${iUse}`);

  /*
   * 「拦住时不丢输入」要断言的是**闸门自身那一段**里没有清空动作。
   *
   * 不能在全文里找"闸门之后有没有 setPrompt" —— 闸门之后本来就是正常
   * 发送流程（会清输入）。也不能往前找第一个 setPrompt：那是斜杠命令
   * 分支（`/rewind` / `/compact`）里的，那些命令本来就不该受凭据闸约束
   * （`/undo` `/compact` 不需要模型）。
   *
   * 正确的检查：从 `if (credBlocked) {` 到它的 `return;` 之间，只能有
   * notify，不能有 setPrompt / saveDraft / setAttachments。
   */
  const blockStart = chat.indexOf("if (credBlocked) {");
  const blockEnd = chat.indexOf("return;", blockStart);
  const block = blockStart >= 0 && blockEnd > blockStart ? chat.slice(blockStart, blockEnd) : "";
  check("闸门块存在且有 return", block.length > 0);
  check("闸门块内只 notify、不清输入",
    block.includes("notify(")
    && !block.includes("setPrompt(")
    && !block.includes("saveDraft(")
    && !block.includes("setAttachments("),
    block.replace(/\s+/g, " ").slice(0, 120));
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
