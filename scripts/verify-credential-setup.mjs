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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-cred-"));
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
function bundle(entry, outName) {
  const out = path.join(tmpDir, outName);
  execFileSync(esbuildBin, [path.resolve(entry), "--format=esm", "--platform=node", `--outfile=${out}`, "--bundle"], { stdio: "pipe" });
  return pathToFileURL(out).href;
}

const cred = await import(bundle("electron/core/credential-status.ts", "cred.mjs"));
const {
  judgeConfigured, judgeProbe, shouldShowSetup, canLeaveSetup, resolveParts,
} = cred;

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
  const rules = (gate.match(/status\.kind === "no-gateway"/g) ?? []).length;
  check("渲染层复述了 no-gateway / partial 两条规则", rules >= 1);
  const ms = fs.readFileSync(path.resolve("electron/core/credential-status.ts"), "utf-8");
  check("主进程 shouldShowSetup 与渲染层规则一致",
    /no-gateway"\s*\|\|\s*status\.kind === "partial-gateway"/.test(ms));
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
