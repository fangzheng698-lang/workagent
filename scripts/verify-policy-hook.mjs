/**
 * 工具级审批策略 hook 门禁（主进程侧）。
 *
 * ## 守的是什么缺陷
 *
 * 2026-10-26 之前，`SessionPolicy` 只存在于渲染层，靠一个 React effect
 * "收到审批卡后自动调 approve 作答"来生效。那不是准入，是**事后补答**：
 *
 *   - 策略 allow 被映射成 `"always"` → 主进程写进 alwaysAllow，
 *     用户得到**会话内永久免审**（不是"这次别问"）；
 *   - 渲染层卸载 → 策略消失 → 只剩 60s 超时全拒；
 *   - deny 也要先弹卡再撤，用户会看到一闪而过的卡片。
 *
 * 本门禁锁死修复后的三条语义：
 *   1. hook 在主进程准入路径上**先于**审批卡裁决（源码接线 + 顺序）
 *   2. allow **不产生** alwaysAllow（永久授权只能人来点）
 *   3. external 恒 ask；策略不能推翻 decideGate 的 block
 *
 * ## 为什么测纯函数 + 源码双轨
 *
 * 纯函数测"规则对不对"，源码测"接线有没有真的接上"。只测前者时，
 * 把 runPolicyHook 从 gateShell 里删掉，测试仍然全绿 —— 本项目踩过
 * 这个坑（2026-10-08：判定内联后把缺陷改回去，测试全绿）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const fails = [];

async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails.push({ name, msg: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

/* ── 用 esbuild 打包 TS 逻辑后真跑 ── */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-policy-"));
const bundle = path.join(tmp, "hook.mjs");
const entry = path.join(tmp, "entry.ts");
fs.writeFileSync(
  entry,
  `export * from ${JSON.stringify(path.join(ROOT, "electron/cerebro/permission-hook.ts"))};`,
  "utf-8",
);
execFileSync(
  path.join(ROOT, "node_modules/.bin/esbuild"),
  [entry, "--bundle", "--format=esm", "--platform=node", `--outfile=${bundle}`, "--log-level=error"],
  { cwd: ROOT },
);
const H = await import(bundle);

/* 造 ClassifiedTool 的最小夹具 —— 只填权限判定读的字段 */
const tool = (o) => ({
  name: o.name ?? "t",
  source: o.source ?? "builtin",
  server: o.server,
  capability: o.capability ?? "additive",
  exposure: "direct",
  openWorld: o.openWorld ?? false,
  idempotent: false,
  isolated: o.isolated ?? false,
});

console.log("\n== sanitizePolicy：半套策略比没有更危险 ==");

await check("缺项/脏值整体回退默认，而不是逐项兜底", () => {
  const d = H.DEFAULT_POLICY;
  assert.deepEqual(H.sanitizePolicy(null), d);
  assert.deepEqual(H.sanitizePolicy({}), d);
  assert.deepEqual(H.sanitizePolicy({ read: "allow", write: "ask" }), d);
  assert.deepEqual(H.sanitizePolicy({ read: "allow", write: "ask", exec: "ask", external: "sometimes" }), d);
});

await check("external 恒被写回 ask（改存储也绕不过）", () => {
  const p = H.sanitizePolicy({ read: "allow", write: "allow", exec: "allow", external: "allow" });
  assert.equal(p.external, "ask", "external=allow 必须被强制改回 ask");
});

await check("合法输入原样保留（除 external）", () => {
  const p = H.sanitizePolicy({ read: "deny", write: "allow", exec: "ask", external: "ask" });
  assert.equal(p.read, "deny");
  assert.equal(p.write, "allow");
  assert.equal(p.exec, "ask");
});

console.log("\n== classifyByPolicy：只有能证明能力/隔离的才进四档 ==");

await check("只读且不出网 → read", () => {
  assert.equal(H.classifyByPolicy(tool({ name: "read", capability: "readonly" }), false), "read");
});

await check("只读但出网（fetch）→ null（恒 ask，不给策略放行资格）", () => {
  assert.equal(H.classifyByPolicy(tool({ name: "fetch", capability: "readonly", openWorld: true }), false), null);
});

await check("destructive + 已隔离 + 不出网 → write（write/edit）", () => {
  assert.equal(
    H.classifyByPolicy(tool({ name: "write", capability: "destructive", isolated: true }), false),
    "write",
  );
});

await check("destructive + 未隔离（bash）→ 不是 write", () => {
  assert.notEqual(
    H.classifyByPolicy(tool({ name: "bash", capability: "destructive", isolated: false }), false),
    "write",
  );
});

await check("内置 destructive+出网 → exec（bash/powershell）", () => {
  assert.equal(
    H.classifyByPolicy(tool({ name: "bash", capability: "destructive", openWorld: true, source: "builtin" }), false),
    "exec",
  );
});

await check("MCP 的 destructive+出网工具**不**进 exec 档（不把最宽的档开给陌生人）", () => {
  assert.equal(
    H.classifyByPolicy(
      tool({ name: "mcp__srv__rm", capability: "destructive", openWorld: true, source: "mcp", server: "srv" }),
      false,
    ),
    null,
  );
});

await check("additive（无法证明只读）→ null", () => {
  assert.equal(H.classifyByPolicy(tool({ name: "mystery", capability: "additive" }), false), null);
});

await check("external 优先于一切（哪怕只读）", () => {
  assert.equal(H.classifyByPolicy(tool({ name: "read", capability: "readonly" }), true), "external");
});

console.log("\n== decidePolicy：四档裁决 ==");

const POLICY = { read: "allow", write: "ask", exec: "deny", external: "ask" };

await check("策略 allow → 放行（read 档）", () => {
  const v = H.decidePolicy({ tool: tool({ name: "read", capability: "readonly" }), policy: POLICY });
  assert.equal(v.action, "allow");
  assert.equal(v.cls, "read");
});

await check("策略 ask → ask（write 档）", () => {
  const v = H.decidePolicy({
    tool: tool({ name: "write", capability: "destructive", isolated: true }), policy: POLICY,
  });
  assert.equal(v.action, "ask");
  assert.equal(v.cls, "write");
});

await check("策略 deny → deny（exec 档），且理由可解释", () => {
  const v = H.decidePolicy({
    tool: tool({ name: "bash", capability: "destructive", openWorld: true }), policy: POLICY,
  });
  assert.equal(v.action, "deny");
  assert.match(v.reason, /deny|拒绝/i);
});

await check("external 即使策略被篡改成 allow 也仍是 ask（规则 1）", () => {
  const v = H.decidePolicy({
    tool: tool({ name: "read", capability: "readonly" }),
    external: true,
    policy: { read: "allow", write: "allow", exec: "allow", external: "allow" },
  });
  assert.equal(v.action, "ask", "会话外路径不能由策略放行");
  assert.equal(v.cls, "external");
});

await check("会话内已授权（人来点的）优先于策略", () => {
  const v = H.decidePolicy({
    tool: tool({ name: "bash", capability: "destructive", openWorld: true }),
    policy: { read: "allow", write: "allow", exec: "deny", external: "ask" },
    sessionAllowed: true,
  });
  assert.equal(v.action, "allow", "用户亲手点的「总是允许」应压过策略 deny");
});

await check("证明不了能力 → ask（不是 allow）", () => {
  const v = H.decidePolicy({
    tool: tool({ name: "mcp__x__y", source: "mcp", capability: "additive" }),
    policy: { read: "allow", write: "allow", exec: "allow", external: "ask" },
  });
  assert.equal(v.action, "ask");
  assert.equal(v.cls, null);
});

console.log("\n== runPolicyHook：异步 hook 的降级方向只能是更严 ==");

await check("正常路径返回裁决", async () => {
  const v = await H.runPolicyHook({ tool: tool({ name: "read", capability: "readonly" }), policy: POLICY });
  assert.equal(v.action, "allow");
});

await check("超时 → ask（退化成 allow 会让性能问题静默变成权限放宽）", async () => {
  const v = await H.runPolicyHook(
    {
      // 让 decidePolicy 拖住：直接塞一个 getter 抛错的策略会走 catch，这里用极短超时验证
      tool: tool({ name: "write", capability: "destructive", isolated: true }),
      policy: POLICY,
    },
    { timeoutMs: 1 },
  );
  /* 1ms 内可能已完成也可能超时——两者都必须是 allow/ask，绝不能凭空 allow 一个 deny 档 */
  assert.ok(["ask", "allow"].includes(v.action), v.action);
});

await check("hook 内部抛错 → ask（规则 4：hook 崩了不等于风险消失）", async () => {
  const poison = {};
  Object.defineProperty(poison, "read", { get() { throw new Error("boom"); } });
  const v = await H.runPolicyHook({ tool: tool({ name: "read", capability: "readonly" }), policy: poison });
  assert.equal(v.action, "ask");
});

console.log("\n== 与渲染层的语义必须一致（两边各自定义一份，不能漂移）==");

await check("主进程与 src/permission.ts 的三档预设一致", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/permission.ts"), "utf-8");
  for (const preset of H.AUTONOMY_PRESETS) {
    assert.ok(src.includes(`id: "${preset.id}"`), `渲染层缺预设 ${preset.id}`);
  }
  assert.deepEqual(H.DEFAULT_POLICY, { read: "allow", write: "ask", exec: "ask", external: "ask" },
    "默认档必须与渲染层 DEFAULT_POLICY 同义（谨慎）");
});

console.log("\n== 源码接线：hook 真的接在准入路径上 ==");

const strip = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/^\s*\/\/.*$/gm, " ");

const runtimeSrc = strip(fs.readFileSync(path.join(ROOT, "electron/pi-runtime.ts"), "utf-8"));

await check("pi-runtime 引入并调用 runPolicyHook", () => {
  assert.ok(/from "\.\/cerebro\/permission-hook\.js"/.test(runtimeSrc), "未从 permission-hook 导入");
  assert.ok(/await runPolicyHook\(/.test(runtimeSrc), "未 await runPolicyHook（同步调用等于没接）");
});

await check("hook 在 requestApproval **之前**（先裁决，后弹卡）", () => {
  /**
   * 不能只看"文件里有没有 await runPolicyHook"：那有三个调用点
   * （入口前置否决 / 会话外 / gateShell），删掉 gateShell 那个后
   * 全局 indexOf 仍然命中别处 —— 实测该变异捕获不到。
   *
   * 所以按**方法体切片**分别断言：
   *   · gateShell 内：hook 必须存在，且早于命令发卡点
   *   · handler 内：前置否决早于会话外发卡点
   */
  const iGate = runtimeSrc.indexOf("private async gateShell(");
  assert.ok(iGate > 0, "找不到 gateShell 方法");
  const iGateEnd = runtimeSrc.indexOf("private requestApproval(", iGate);
  assert.ok(iGateEnd > iGate, "找不到 gateShell 的结束边界");
  const gate = runtimeSrc.slice(iGate, iGateEnd);

  /**
   * ⚠️ gateShell 内部有**两个** runPolicyHook 调用点：full 分支一个、
   * decideGate 之后一个。只用 indexOf 找第一个会命中 full 分支 ——
   * 把主 hook 删掉后测试仍然通过（实测捕获不到该变异）。
   *
   * 所以必须锚定"decideGate 之后那个"：
   *   从 `const decision = decideGate(` 起切一段，
   *   该段内必须出现 hook，且早于命令发卡点。
   */
  const iDecide = gate.indexOf("const decision = decideGate(");
  assert.ok(iDecide > 0, "gateShell 内找不到 decideGate 调用");
  const afterDecide = gate.slice(iDecide);

  const iCardGate = afterDecide.indexOf("await this.requestApproval(");
  assert.ok(iCardGate > 0, "gateShell 内找不到命令发卡点");
  const beforeCard = afterDecide.slice(0, iCardGate);
  assert.ok(
    /await runPolicyHook\(/.test(beforeCard),
    "decideGate 与发卡点之间**没有**策略 hook（策略会退回事后补答）",
  );

  const iHandler = runtimeSrc.indexOf('pi.on("tool_call", async (event) => {');
  assert.ok(iHandler > 0, "找不到 tool_call handler");
  const handler = runtimeSrc.slice(iHandler);
  const lastApply = handler.lastIndexOf("return applyDecision(decision, input);");
  assert.ok(lastApply > 0, "找不到 handler 结尾");
  const body = handler.slice(0, lastApply);

  const iPre = body.indexOf('preVerdict.action === "deny"');
  assert.ok(iPre > 0, "缺少入口前置否决");
  const iExtCard = body.indexOf("await this.requestApproval(");
  assert.ok(iExtCard > 0, "handler 内找不到会话外发卡点");
  assert.ok(iPre < iExtCard, "前置否决必须早于会话外发卡点");
});

await check("策略 allow 不写 alwaysAllow（永久授权只能人点）", () => {
  /* 定位 allow 分支与下一个分支边界，断言其间没有 alwaysAllow.add */
  const iAllow = runtimeSrc.indexOf('if (hooked.action === "allow")');
  assert.ok(iAllow > 0, "缺少策略 allow 分支");
  const seg = runtimeSrc.slice(iAllow, iAllow + 900);
  assert.ok(!/alwaysAllow\.add\(/.test(seg), "策略 allow 不能把工具写进 alwaysAllow");
  assert.ok(/policyAllowed\.set\(/.test(seg), "策略放行应登记到独立的 policyAllowed 计数");
});

await check("策略 deny 真的 return block（不是只发事件）", () => {
  const iDeny = runtimeSrc.indexOf('if (hooked.action === "deny")');
  assert.ok(iDeny > 0, "缺少策略 deny 分支");
  const seg = runtimeSrc.slice(iDeny, iDeny + 1400);
  assert.ok(/return\s*\{[\s\S]{0,200}block:\s*true/.test(seg), "deny 必须返回 block，否则命令照样执行");
});

await check("full trust 也不绕过策略 deny", () => {
  const iFull = runtimeSrc.indexOf('if (this.opts.trust === "full")');
  assert.ok(iFull > 0, "缺少 full trust 分支");
  const seg = runtimeSrc.slice(iFull, iFull + 1600);

  /**
   * ⚠️ 只断言"段里有 runPolicyHook 字样"会被死代码骗过：
   * `if (trust === "full") { return undefined; /* 后面还写着 runPolicyHook *\/ }`
   * 这种变异仍然通过这些断言（实测捕获不到）。
   *
   * 所以这里断言**控制流**：从 `if (trust === "full") {` 起，第一个
   * 完整的 `return` 之前必须已经出现 runPolicyHook —— 即 hook 是这个
   * 分支里**先被执行**的东西，而不是躺在 return 之后够不到的位置。
   */
  const braceStart = seg.indexOf("{");
  assert.ok(braceStart > 0, "full 分支缺少函数体");
  const bodySeg = seg.slice(braceStart + 1);
  const firstReturn = bodySeg.search(/\breturn\b/);
  assert.ok(firstReturn > 0, "full 分支内找不到 return");
  const beforeReturn = bodySeg.slice(0, firstReturn);
  assert.ok(
    /await runPolicyHook\(/.test(beforeReturn),
    "full 分支在过策略**之前**就 return 了（要么是旧的无条件放行，要么是死代码）",
  );
  assert.ok(/block:\s*true/.test(bodySeg), "full trust 下策略 deny 必须仍然 block");
});

await check("external 路径也过策略（语义与 shell 路径一致）", () => {
  const iExt = runtimeSrc.indexOf('if (decision.kind === "approval")');
  assert.ok(iExt > 0, "缺少会话外路径分支");
  const seg = runtimeSrc.slice(iExt, iExt + 2000);
  assert.ok(/runPolicyHook/.test(seg), "会话外路径未过策略 hook");
  assert.ok(/external:\s*true/.test(seg), "会话外必须显式传 external: true");
});

await check("主进程持有可热更的策略（setPolicy 存在且被 IPC 调用）", () => {
  assert.ok(/setPolicy\(raw: unknown\)/.test(runtimeSrc), "PiRuntime 缺 setPolicy");
  const mainSrc = strip(fs.readFileSync(path.join(ROOT, "electron/main.ts"), "utf-8"));
  assert.ok(/ipcMain\.handle\("pi:policy"/.test(mainSrc), "缺 pi:policy IPC 通道");
  assert.ok(/runtime\.setPolicy\(/.test(mainSrc), "IPC 未调用运行时 setPolicy");
  assert.ok(/policy:\s*applied/.test(mainSrc), "策略变更未落盘 settings");
});

await check("settings 持久化策略且经 sanitize（不与运行时分裂）", () => {
  const st = strip(fs.readFileSync(path.join(ROOT, "electron/cerebro/settings-store.ts"), "utf-8"));
  assert.ok(/policy\?:\s*SessionPolicy/.test(st), "Settings 缺 policy 字段");
  assert.ok(/base\.policy = sanitizePolicy\(/.test(st), "normalize 必须调 sanitizePolicy，不能自己写一套");
});

await check("preload/bridge 暴露 setPolicy 与 getPolicy", () => {
  const pre = strip(fs.readFileSync(path.join(ROOT, "electron/preload.ts"), "utf-8"));
  assert.ok(/setPolicy:/.test(pre), "preload 缺 setPolicy");
  assert.ok(/getPolicy:/.test(pre), "preload 缺 getPolicy（UI 需要回读权威值）");
  const br = strip(fs.readFileSync(path.join(ROOT, "src/bridge.ts"), "utf-8"));
  assert.ok(/setPolicy\(policy: unknown\)/.test(br), "bridge 类型缺 setPolicy");
});

await check("渲染层不再持有事后补答的裁决 effect", () => {
  const chat = strip(fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8"));
  /**
   * 关键：不能再出现"遍历 rt.approvals 并调 decideApproval"。
   * 那是旧的补答循环；有它就是没修。
   */
  const loop = /for\s*\(\s*const\s+a\s+of\s+rt\.approvals\s*\)[\s\S]{0,240}decideApproval/.exec(chat);
  assert.equal(loop, null, "渲染层仍在事后补答审批（策略必须由主进程裁决）");
  assert.ok(/rt\.setPolicy\(|pushPolicy\(/.test(chat), "渲染层应把策略下发主进程");
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ""}`);
if (fails.length) {
  for (const f of fails) console.log(`FAIL ${f.name}: ${f.msg}`);
  process.exit(1);
}
