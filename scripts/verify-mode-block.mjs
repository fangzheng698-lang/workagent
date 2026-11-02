/**
 * 模式约束统一门禁 —— 锁住「四种模式都走同一个组装点」。
 *
 * ## 为什么这条门禁必要（改造前是散的）
 *
 * 改造前四种模式对主会话的约束是三套写法：
 *   · chat   —— 不加
 *   · plan   —— ChatPage 里手拼
 *   · goal   —— goal.ts 里手拼
 *   · agents —— **完全没有**，只在被拦下时临时补一句
 *
 * 最严重的后果不是"措辞不一致"，而是 **agents 模式执行成功后，
 * 主会话模型根本不知道协作发生过** —— 结果只进了 UI 提示条，
 * 没进模型上下文。用户看到"2/2 成功"，正文却像没发生过。
 *
 * 这类缺陷不会报错、不会失败，只是"看着有功能但其实断了"。
 * 所以要用门禁把"每个模式都有约束块 + 都来自同一函数"钉住。
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-modeblock-"));
const outfile = path.join(dir, "mb.mjs");
await build({
  entryPoints: [path.resolve("src/mode-block.ts")],
  bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent",
});
const M = await import(`file://${outfile}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

const MODES = ["chat", "plan", "goal", "agents"];

/* ═══════════ ① 每个模式都必须有明确结论 ═══════════ */

await test("四种模式都能组装出约束块（chat 允许为空）", () => {
  for (const m of MODES) {
    const block = M.buildModeBlock(m);
    assert.equal(typeof block, "string", `${m} 必须返回字符串`);
    if (m === "chat") {
      assert.equal(block, "", "chat 用默认行为，不该有额外约束");
    } else {
      assert.ok(block.length > 0, `${m} 必须有约束块，否则该模式等于没有语义`);
    }
  }
});

await test("modeNeedsBlock 与实际产出一致（防止新增模式被漏掉）", () => {
  for (const m of MODES) {
    const has = M.buildModeBlock(m).length > 0;
    assert.equal(M.modeNeedsBlock(m), has, `${m} 的声明与实现不一致`);
  }
});

await test("plan/goal 的约束块带明确的模式标签", () => {
  assert.match(M.buildModeBlock("plan"), /\[工作模式：计划\]/);
  assert.match(M.buildModeBlock("goal"), /\[工作模式：目标\]/);
});

await test("图模式有派工约束，且不改变对话模式", () => {
  assert.match(M.buildModeBlock("graph"), /\[工作模式：图\]/);
  assert.match(M.buildModeBlock("graph"), /add_work/);
  assert.equal(M.buildModeBlock("chat"), "");
  assert.equal(M.modeNeedsBlock("graph"), true);
});

/* ═══════════ ② plan 模式必须禁止动手 ═══════════ */

await test("plan 模式明确禁止修改文件与执行命令", () => {
  const b = M.buildModeBlock("plan");
  assert.match(b, /不要修改任何文件/);
  assert.match(b, /不要执行任何命令/);
});

/* ═══════════ ③ agents 模式：必须区分「协作发生」与「被拦回单干」 ═══════════ */

/**
 * 这是本次改造的核心。改造前 agents 模式正常跑完**没有**任何约束块，
 * 主会话对此一无所知 —— 于是它可能凭空虚构成"我的子任务们…"。
 */
await test("agents 模式在协作发生后必须给出拓扑、完成数、产物路径", () => {
  const b = M.buildModeBlock("agents", {
    shape: "multi-agent",
    topology: "supervisor",
    okCount: 2,
    total: 3,
    details: [
      { title: "写缓存说明", ok: true },
      { title: "写幂等说明", ok: true },
      { title: "写限流说明", ok: false },
    ],
    unfinished: [{ title: "写限流说明", reason: "超时" }],
    costFactor: "3–10×",
    outputPaths: ["out/cache.md", "out/idem.md"],
  });

  assert.match(b, /supervisor/, "要告诉模型走的是哪条拓扑");
  assert.match(b, /2\/3/, "要给出完成数，避免模型自己算错");
  assert.match(b, /3–10×/, "要给出成本口径");
  assert.match(b, /out\/cache\.md/, "必须给出产物路径，否则模型看不到细节");
  assert.match(b, /超时/, "未完成的原因必须透传");
  assert.match(b, /✅|❌/, "子任务成败要可见");
});

await test("agents 模式被拦回单干时，明确禁止模型假设存在子任务", () => {
  const b = M.buildModeBlock("agents", {
    shape: "single",
    topology: null,
    okCount: 0,
    total: 0,
    details: [],
    unfinished: [],
    reason: "没有并行机会",
  });
  assert.match(b, /单智能体/);
  assert.match(b, /不要.{0,10}假设.{0,10}子任务|不要去假设/, "必须禁止虚构成协作");
  assert.match(b, /没有并行机会/, "要带上真实理由");
});

/**
 * 单干与协作的块不能长得一样 —— 否则模型无法分辨自己处在哪种情形。
 */
await test("single 与 multi-agent 的约束块必须显著不同", () => {
  const single = M.buildModeBlock("agents", {
    shape: "single", topology: null, okCount: 0, total: 0,
    details: [], unfinished: [],
  });
  const multi = M.buildModeBlock("agents", {
    shape: "multi-agent", topology: "supervisor", okCount: 1, total: 1,
    details: [{ title: "x", ok: true }], unfinished: [],
  });
  assert.notEqual(single, multi);
  assert.ok(!/完成情况/.test(single), "单干不该有'完成情况'这种协作字段");
});

/* ═══════════ ④ 接线：各处必须真的调用同一个函数 ═══════════ */

const strip = (p) =>
  readFileSync(path.resolve(p), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");

const chatSrc = strip("src/pages/ChatPage.tsx");
const goalSrc = strip("src/goal.ts");

await test("ChatPage 的 plan 分支走 buildModeBlock（不再手拼）", () => {
  assert.ok(/buildModeBlock\(\s*"plan"\s*\)/.test(chatSrc), "plan 应调用统一组装");
  assert.ok(!/\[工作模式：计划\]/.test(chatSrc), "不该在 ChatPage 里再手拼计划文案");
});

await test("ChatPage 的 agents 两条路径（拦截 / 正常）都走 buildModeBlock", () => {
  const calls = [...chatSrc.matchAll(/buildModeBlock\(\s*"agents"/g)];
  assert.ok(calls.length >= 2,
    `拦截路径与正常路径都要走统一组装，实际找到 ${calls.length} 处`);
});

await test("agents 正常路径必须把结果交回主会话（rt.send），不能只弹提示", () => {
  /**
   * 缺口的本质：只 notify 不 send，结果就只进 UI 不进上下文。
   * 这里断言 agents 分支里存在"带上 outcome 的 send"。
   */
  assert.ok(/buildModeBlock\(\s*"agents",\s*outcome\s*\)/.test(chatSrc),
    "正常路径应把 outcome 组装后 send 给主会话");
  assert.ok(/const outcome:\s*AgentsOutcome/.test(chatSrc), "应构造结构化 outcome");
});

await test("goal.ts 的模式声明也走统一组装（不再手拼）", () => {
  assert.ok(/buildModeBlock\(\s*"goal"\s*\)/.test(goalSrc));
  assert.ok(!/\[工作模式：目标\]/.test(goalSrc), "不该在 goal.ts 里再手拼");
});

/* ═══════════ ⑤ 不该有的东西：渲染层不再决定 workerCount ═══════════ */

await test("ChatPage 不再硬编码 workerCount（交给主进程按配额算）", () => {
  assert.ok(!/workerCount:\s*\d/.test(chatSrc),
    "渲染层不该决定开几个执行体 —— 配额/形态/任务数只有主进程同时掌握");
});

console.log("\n模式约束统一门禁完成");
