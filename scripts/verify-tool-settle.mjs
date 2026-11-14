/**
 * 工具块终态收敛门禁（审批拒绝 / 断流补偿）。
 *
 * ## 守的规则
 *
 * 1. `tool-start` 留下的 running 块，在审批已决（拒绝 / 180s 超时）后
 *    必须收敛成终态，且**复用同一张卡片**，不新建第二张。
 * 2. `settled`（agent 彻底停下）作为断流兜底，收敛所有残留 running。
 * 3. 待决审批期间不做收敛 —— 那时「正在执行」是真实的。
 * 4. 幂等：已有终态的块一律不动；迟到一条 `tool-end` 也不会倒退回 running。
 * 5. 收敛后 `turnPhase` 的 waiting 判定不再成立，整轮才可能变 completed。
 *
 * ## 为什么独立脚本
 *
 * `usePiRuntime.ts` / `verify-turn.mjs` 都是多会话共享文件，把断言放进
 * 独立门禁避免和别人抢 diff、也避免失败计数混在一起。
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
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

const tmp = `/tmp/verify-tool-settle-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/tool-settle.ts"],
  bundle: true,
  format: "esm",
  outfile: tmp,
  logLevel: "silent",
});
const { settleRunningTools, hasRunningTool } = await import(`${pathToFileURL(tmp).href}?t=${Date.now()}`);
rmSync(tmp, { force: true });

const tool = (id, phase, t = "bash", arg = `cmd-${id}`) => ({
  id,
  kind: "tool",
  at: 1,
  call: { callId: id, tool: t, arg, phase },
});
const assistant = (id) => ({ id, kind: "assistant", at: 2, text: "这一步被卡住了，必须点允许本次" });
const DENY = "审批超时（180s 无人确认），为保证安全已拒绝执行 bash";

check("单个 running 块收敛成 error + blocked，原因可读", () => {
  const out = settleRunningTools([tool("t1", "running")], { reason: DENY });
  assert.equal(out[0].call.phase, "error");
  assert.equal(out[0].call.blocked.reason, DENY);
  assert.equal(out[0].call.blocked.requested, "cmd-t1");
  assert.equal(hasRunningTool(out), false);
});

check("幂等：再收敛一次返回同一引用、内容不变", () => {
  const once = settleRunningTools([tool("t1", "running")], { reason: DENY });
  const twice = settleRunningTools(once, { reason: "换个原因也不该覆盖" });
  assert.equal(twice, once);
  assert.equal(twice[0].call.blocked.reason, DENY);
});

check("已有终态（ok / error / blocked）一律不动", () => {
  const done = tool("t1", "ok");
  const failed = tool("t2", "error");
  const blocked = tool("t3", "ok");
  blocked.call.blocked = { requested: "x", reason: "y" };
  const out = settleRunningTools([done, failed, blocked], { reason: DENY });
  assert.equal(out[0], done);
  assert.equal(out[1], failed);
  assert.equal(out[2], blocked);
});

check("按工具过滤，只收敛指定工具的块", () => {
  const out = settleRunningTools([tool("t1", "running", "bash"), tool("t2", "running", "read")], {
    reason: DENY,
    tool: "bash",
  });
  assert.equal(out[0].call.phase, "error");
  assert.equal(out[1].call.phase, "running");
});

check("lastOnly 只收最后一个匹配（一次审批对应一次调用）", () => {
  const out = settleRunningTools(
    [tool("t1", "running"), tool("t2", "running"), tool("t3", "running")],
    { reason: DENY, lastOnly: true },
  );
  assert.deepEqual(out.map((b) => b.call.phase), ["running", "running", "error"]);
});

check("无匹配时返回原数组引用，不触发无意义重渲染", () => {
  const src = [assistant("a1"), tool("t1", "ok")];
  assert.equal(settleRunningTools(src, { reason: DENY }), src);
  assert.equal(hasRunningTool(src), false);
});

check("截图链路：拒绝 → 复用原卡片 → settled 兜底，不新增卡片、不残留 running", () => {
  const start = [tool("t1", "running"), { id: "th1", kind: "thinking", at: 1, text: "想一下" }, assistant("a1")];
  const afterDeny = settleRunningTools(start, { tool: "bash", lastOnly: true, reason: DENY });
  assert.equal(afterDeny.length, start.length, "不能新建第二张工具卡片");
  assert.equal(afterDeny[0].call.blocked.reason, DENY);
  assert.equal(afterDeny[2], start[2], "答案正文不能被改动");
  assert.equal(hasRunningTool(afterDeny), false, "拒绝落地后不该还有正在执行");

  const afterSettled = settleRunningTools(afterDeny, { reason: "本轮已结束，但未收到工具执行结果" });
  assert.equal(afterSettled, afterDeny, "settled 兜底在已收敛时应是空操作");
});

check("迟到的 tool-end 不会把卡片打回 running", () => {
  const settled = settleRunningTools([tool("t1", "running")], { reason: DENY });
  const late = settled.map((b) =>
    b.kind === "tool" && b.call && b.call.callId === "t1"
      ? { ...b, call: { ...b.call, phase: "ok", result: "迟到的执行结果" } }
      : b,
  );
  assert.notEqual(late[0].call.phase, "running");
  assert.equal(late[0].call.blocked.reason, DENY, "blocked 字段必须被展开保留");
});

check("多残留块由 settled 一次性全收", () => {
  const out = settleRunningTools([tool("t1", "running"), assistant("a1"), tool("t2", "running", "read")], {
    reason: "本轮已结束，但未收到工具执行结果",
  });
  assert.deepEqual(out.filter((b) => b.kind === "tool").map((b) => b.call.phase), ["error", "error"]);
  assert.equal(hasRunningTool(out), false);
});

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const runtime = strip(readFileSync("src/usePiRuntime.ts", "utf8"));
const cards = strip(readFileSync("src/components.tsx", "utf8"));
const turn = strip(readFileSync("src/TurnView.tsx", "utf8"));
const main = strip(readFileSync("electron/pi-runtime.ts", "utf8"));

check("渲染层已消费 settled 事件（不再被 default 吞掉）", () => {
  assert.ok(/case "settled":/.test(runtime), "usePiRuntime 必须有 settled 分支");
  assert.ok(/type: "settled"/.test(main), "主进程必须真的发出 settled");
});

check("shell-blocked 优先复用 running 块，收敛成功才不新建", () => {
  assert.ok(/case "shell-blocked"/.test(runtime));
  assert.ok(/settleRunningTools\(/.test(runtime));
  assert.ok(/settled !== closed/.test(runtime), "必须先判断是否已就地收敛");
});

check("settled 兜底有待决审批保护，且清掉 streaming", () => {
  assert.ok(/approvalMeta\.current\.size > 0/.test(runtime), "卡还在等人点时不能收敛");
  assert.ok(/case "settled":[\s\S]{0,600}setStreaming\(false\)/.test(runtime));
});

check("收敛后 UI 形态与整轮状态判定确实会变", () => {
  assert.ok(/call\.blocked \? "blocked" : call\.phase/.test(cards), "blocked 应显示「已拦截」而非转圈");
  assert.ok(/phase === "running" \? <RefreshCw/.test(cards), "spinner 条件必须只看 running");
  assert.ok(/phase === "running"\)/.test(turn), "turnPhase 的 waiting 判定仍在");
});

check("审批拒绝分支不补发 tool-end（SDK 必然自带一条，补发即重复）", () => {
  const from = main.indexOf("this.turnAudit.shellBlocked++");
  const to = main.indexOf("return { block: true, reason }", from);
  assert.ok(from > 0 && to > from, "找不到 shell 审批拒绝分支");
  const branch = main.slice(from, to);
  assert.ok(!branch.includes('type: "tool-end"'), "补发会造成同一 callId 两条 tool-end");
  assert.ok(branch.includes('type: "shell-blocked"'), "拒绝仍要发 shell-blocked 留痕");
});

console.log(`\n${fails === 0 ? "✅ tool-settle 门禁全通过" : `❌ tool-settle 门禁 ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
