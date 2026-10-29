/**
 * 规划模式必须下发已有的 plan-only，而不是只改提示词。
 *
 * ## 守的缺陷
 *
 * `modes.ts` 的 plan.canMutate=false 只活在菜单文案里。真正拒写的是
 * 自治度预设 plan-only，但它和模式是两套开关。用户切到「计划」时，
 * 如果页面只改 mode、不经 setPolicy 下发，主进程仍按原档放行写文件。
 *
 * ## 为什么必须有变异
 *
 * 只断言函数"进入 plan 会返回 deny"不够：把 ChatPage 的
 * policyForModeChange 调用删掉，函数测试仍然全绿。所以后半段直接改
 * 页面源码再跑同一组断言，拆线必须失败。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-plan-gate-"));
const bundle = path.join(tmp, "permission.mjs");
execFileSync(
  path.join(ROOT, "node_modules/.bin/esbuild"),
  [
    path.join(ROOT, "src/permission.ts"),
    "--bundle", "--format=esm", "--platform=node",
    `--outfile=${bundle}`, "--log-level=error",
  ],
  { cwd: ROOT },
);
const P = await import(pathToFileURL(bundle).href);

const cautious = P.presetById("cautious").policy;
const balanced = P.presetById("balanced").policy;
const planOnly = P.presetById("plan-only").policy;

console.log("\n== 模式切换必须改策略，不能只改文案 ==");

await check("进入 plan：下发 plan-only，并记住进入前的档", () => {
  const r = P.policyForModeChange("chat", "plan", balanced, { saved: null });
  assert.equal(r.policy.write, "deny");
  assert.equal(r.policy.exec, "deny");
  assert.deepEqual(r.hold.saved, balanced);
  assert.notEqual(r.policy, balanced, "不能把原对象改写成 plan-only");
});

await check("离开 plan：交还进入前的档，不重置成默认", () => {
  const r = P.policyForModeChange("plan", "goal", planOnly, { saved: balanced });
  assert.deepEqual(r.policy, balanced);
  assert.equal(r.hold.saved, null);
});

await check("没有暂存时离开 plan：保持当前策略，不猜默认档", () => {
  const r = P.policyForModeChange("plan", "chat", cautious, { saved: null });
  assert.deepEqual(r.policy, cautious);
});

await check("非 plan 之间切换不动策略", () => {
  const r = P.policyForModeChange("chat", "agents", balanced, { saved: null });
  assert.deepEqual(r.policy, balanced);
  assert.equal(r.hold.saved, null);
});

await check("重复进入 plan 不把 plan-only 当成用户原档", () => {
  const first = P.policyForModeChange("chat", "plan", balanced, { saved: null });
  const again = P.policyForModeChange("plan", "plan", first.policy, first.hold);
  assert.deepEqual(again.hold.saved, balanced, "原档被 plan-only 覆盖后，退出就还不回去");
});

await check("用户本来就在仅规划：退出后仍是仅规划", () => {
  const entered = P.policyForModeChange("chat", "plan", planOnly, { saved: null });
  const left = P.policyForModeChange("plan", "chat", entered.policy, entered.hold);
  assert.deepEqual(left.policy, planOnly);
});

await check("plan-only 的写和执行是拒绝，不是询问", () => {
  const p = P.planModePolicy();
  assert.equal(p.write, "deny");
  assert.equal(p.exec, "deny");
  assert.equal(p.read, "allow");
});

console.log("\n== 页面必须真的调用这次下发 ==");

function pageSource() {
  return fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

await check("模式切换走 policyForModeChange，不再直接 setMode", () => {
  const src = pageSource();
  assert.ok(/policyForModeChange\(/.test(src), "ChatPage 没有调用策略切换");
  assert.ok(/onModeChange=\{changeMode\}/.test(src), "菜单仍直接 setMode，规划模式不会下发闸门");
  assert.ok(!/onModeChange=\{setMode\}/.test(src), "仍有一条绕过闸门的模式入口");
});

await check("输入框不再放第二套自治度开关", () => {
  const src = pageSource();
  assert.ok(!/PolicyPopover/.test(src), "自治度弹层还在，用户仍会看到「仅规划」和计划模式两套入口");
  assert.ok(!/policyOpen/.test(src), "自治度按钮状态还在");
  assert.ok(!/ShieldHalf/.test(src), "输入框上的自治度按钮还在");
});

await check("临时 plan-only 不写进会话存储", () => {
  const src = pageSource();
  assert.ok(/planHoldRef\.current\.saved \?\? policy/.test(src), "落盘仍可能把临时档写成用户选择");
});

await check("渲染层默认档不是 plan-only", async () => {
  const preset = P.presetById("cautious").policy;
  assert.deepEqual(P.DEFAULT_POLICY, preset, "渲染层默认档若是 plan-only，启动同步会把询问盖成拒绝");
});

await check("读回主进程之前不下发初始策略", () => {
  const src = pageSource();
  assert.ok(/policyHydratedRef/.test(src), "缺少主进程读回标记");
  assert.ok(/if \(!policyHydratedRef\.current \|\| mode === "plan"\) return;/.test(src),
    "策略同步仍会在读回前下发渲染层初始值");
});

await check("规划停留期间不再把临时闸回写设置", () => {
  const src = pageSource();
  assert.ok(/mode === "plan"\) return;/.test(src), "策略同步 effect 仍会在规划期间下发临时闸");
});

await check("进规划不落盘，退出才把原档写回", () => {
  const src = pageSource();
  assert.ok(
    /pushPolicy\(transition\.policy,\s*\{\s*persist:\s*next !== "plan"\s*\}\)/.test(src),
    "模式切换没有把 persist 交给现有 setPolicy",
  );
  const main = fs.readFileSync(path.join(ROOT, "electron/main.ts"), "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
  assert.ok(/opts\?\.persist !== false/.test(main), "主进程忽略 persist，临时闸仍会写进全局设置");
  assert.ok(/pi:policy", \(_e, policy: unknown, opts\?: \{ persist\?: boolean \}\)/.test(main),
    "pi:policy 没有接收 persist 开关");
  const preload = fs.readFileSync(path.join(ROOT, "electron/preload.ts"), "utf-8");
  assert.ok(
    /setPolicy:\s*\(policy: unknown, opts\?: \{ persist\?: boolean \}\) =>\s*ipcRenderer\.invoke\("pi:policy", policy, opts\)/.test(preload),
    "preload 没把 persist 传过 IPC。源码开关在，桥接仍只传 policy，临时拒绝会写进设置",
  );
  const built = path.join(ROOT, "dist-electron/preload.cjs");
  assert.ok(fs.existsSync(built), "dist-electron/preload.cjs 不存在，运行中的桥仍是旧签名");
  assert.ok(
    /setPolicy:\s*\(policy, opts\) =>[\s\S]{0,120}invoke\("pi:policy", policy, opts\)/.test(fs.readFileSync(built, "utf-8")),
    "已编译的 preload.cjs 仍只传 policy。改源码不重编桥，规划模式会把拒绝落盘",
  );
});

console.log("\n== 变异：拆掉下发后，同一断言必须失败 ==");

const original = fs.readFileSync(path.join(ROOT, "src/pages/ChatPage.tsx"), "utf-8");
const mutated = original
  .replace(
    "const transition = policyForModeChange(mode, next, live, planHoldRef.current);",
    "const transition = { policy, hold: planHoldRef.current };",
  )
  .replace(
    "void pushPolicy(transition.policy, { persist: next !== \"plan\" });",
    "void pushPolicy(transition.policy);",
  );
assert.notEqual(mutated, original, "变异没有打中下发点，这组测试在验空气");

const mutant = path.join(tmp, "ChatPage.mutant.tsx");
fs.writeFileSync(mutant, mutated);
const mutantSrc = mutated
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/^\s*\/\/.*$/gm, " ");

await check("拆掉 policyForModeChange 后，模式不再下发 plan-only", () => {
  assert.ok(
    !/policyForModeChange\(/.test(mutantSrc),
    "变异源仍在调用下发函数，变异没生效",
  );
  const wired = /policyForModeChange\(/.test(pageSource());
  assert.equal(wired, true, "真实页面本身就没接线，变异对比没有意义");
  assert.notEqual(
    /policyForModeChange\(/.test(mutantSrc),
    wired,
    "拆线下发后断言仍与真实页面相同——这组检查抓不住退回纯文案",
  );
});

await check("拆掉 persist:false 后，临时闸会写进全局设置", () => {
  assert.ok(
    !/persist:\s*next !== "plan"/.test(mutantSrc),
    "变异没有拆掉不落盘开关",
  );
  assert.ok(
    /persist:\s*next !== "plan"/.test(pageSource()),
    "真实页面没有不落盘开关，变异对比没有意义",
  );
});

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(mutant, { force: true });

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ""}`);
if (fails.length) {
  for (const f of fails) console.log(`FAIL ${f.name}: ${f.msg}`);
  process.exit(1);
}
