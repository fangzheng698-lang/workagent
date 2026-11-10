/**
 * 执行形态判定门禁 —— 锁住「不该拆就不要拆」。
 *
 * ## 为什么这条门禁比"能不能拆"的门禁更重要
 *
 * 本仓库此前的默认方向是能拆就拆：prompt 写"可并行的必须拆开"，
 * `looksUnderSplit` 还会把只拆 1 个的计划**强制打回**。改这个方向时，
 * 最危险的失败不是"少拆了"，而是**把不该拆的也拆了** —— 因为它不报错，
 * 只是悄悄多花 3–10 倍 token，并让子任务之间互相污染上下文。
 *
 * 所以这里的断言重心是**否定命题**：给出各类"不该拆"的真实目标，
 * 断言判定结果是 single。
 *
 * ## 判据来源（不是我的偏好）
 *
 * Anthropic《Building multi-agent systems: when and how to use them》：
 *   · 只有三种情形多智能体稳定胜出：上下文污染、可并行、需专业化
 *   · "Outside these situations, the coordination costs typically exceed the benefits."
 *   · 反模式："Dividing by type of work (one agent writes features,
 *     another writes tests, a third reviews code)" →
 *     "subagents spent more tokens on coordination than on actual work"
 *   · 代价："3-10x more tokens than single-agent approaches"
 *
 * Codex subagents 官方：
 *   · "Codex doesn't spawn subagents automatically"
 *   · "Be more careful with parallel write-heavy workflows"
 *   · agents.max_depth 默认 1
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-shape-"));
const outfile = path.join(dir, "shape.mjs");
await build({
  entryPoints: [path.resolve("electron/core/agents/shape.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
});
const S = await import(`file://${outfile}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

/* ═══════════ ① 不该拆：命中问题型拆解边界 ═══════════ */

await test("同一件事的先后阶段（计划→实现）→ 不拆", () => {
  const r = S.decideShape({ goal: "先做架构设计，然后实现这个模块的订单服务" });
  assert.equal(r.shape, "single", `不该拆，实际判为 ${r.shape}：${r.reason}`);
});

await test("同一件事的先后阶段（实现→测试）→ 不拆", () => {
  const r = S.decideShape({ goal: "实现登录功能，然后接着补全测试用例并验证" });
  assert.equal(r.shape, "single");
});

await test("按工种拆（实现/测试/评审）→ 不拆，且理由点名这类拆法", () => {
  const r = S.decideShape({
    goal: "一个 agent 写功能，另一个写测试，再一个做评审，分别列清各自范围",
  });
  assert.equal(r.shape, "single", `按工种拆是明确反模式，实际判为 ${r.shape}`);
  /* 理由要让人看懂"为什么这种拆法不行"，不是一句"不许拆"。 */
  assert.match(r.reason, /按工种拆|交接|丢上下文/);
  assert.ok(
    r.rejected?.some((x) => /按工种拆/.test(x.why)),
    "被否决项里要写明命中的是哪类问题边界",
  );
});

await test("紧耦合的整体重构 → 不拆", () => {
  const r = S.decideShape({ goal: "重构整个鉴权模块，把三处重复逻辑合并成一套" });
  assert.equal(r.shape, "single");
});

await test("需要共享状态（接口对齐）→ 不拆", () => {
  const r = S.decideShape({ goal: "统一前后端的接口协议，保证字段命名和错误码一致" });
  assert.equal(r.shape, "single");
});

/**
 * ★ 这条用例是"闸门独有"的：目标同时满足
 *   · 有多个独立标记（分别）
 *   · 有多个独立交付物（out/a.md、out/b.md）
 *   · 目标够长
 * 若没有"问题型拆解边界"这道闸门，它会一路走到 multi-agent。
 * 用它来保证变异该闸门时门禁**一定**变红 —— 否则闸门形同虚设。
 */
await test("连续阶段 + 多个交付物 → 仍判 single（闸门独有用例）", () => {
  const r = S.decideShape({
    goal:
      "先做架构设计，然后实现订单服务。分别生成 out/a.md 与 out/b.md 两份报告，各至少五段。",
  });
  assert.equal(
    r.shape,
    "single",
    `「先设计再实现」是同一件事的连续阶段，即使要求多个交付物也不该并行；实际 ${r.shape}`,
  );
  assert.ok(
    r.rejected?.some((x) => /先后阶段/.test(x.why)),
    "应明确指出命中的是「同一件事的先后阶段」",
  );
});

/* ═══════════ ② 不该拆：写密集 ═══════════ */

await test("纯写任务 → 不并行（并行写会冲突）", () => {
  const r = S.decideShape({ goal: "修改这三个文件里的日志格式，统一改成结构化输出" });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /写|冲突/);
});

/* ═══════════ ③ 不该拆：默认兜底 ═══════════ */

await test("普通单点任务 → single", () => {
  const r = S.decideShape({ goal: "帮我看看这个函数为什么会返回 undefined" });
  assert.equal(r.shape, "single");
  assert.equal(r.costFactor, "1×");
});

await test("短目标即使有并列标记也不拆（多是同一件事两面）", () => {
  const r = S.decideShape({ goal: "分别说明索引和限流" });
  assert.equal(r.shape, "single", "短目标拆开纯亏");
});

await test("任何 single 判定都必须给出被否决的重形态（可解释）", () => {
  const r = S.decideShape({ goal: "读一下这个配置文件" });
  assert.ok(Array.isArray(r.rejected) && r.rejected.length > 0, "要能说明为什么没升到更重形态");
  assert.ok(r.rejected.every((x) => typeof x.why === "string" && x.why.length > 0));
});

/* ═══════════ ④ 该拆：三类已证实收益 ═══════════ */

await test("多个独立交付物 + 目标够长 → multi-agent", () => {
  const r = S.decideShape({
    goal:
      "分别完成两份独立交付：\n" +
      "(1) 生成 out/report-a.md，详细分析索引加速原理，至少五段；\n" +
      "(2) 生成 out/report-b.md，详细分析限流必要性，至少五段。",
  });
  assert.equal(r.shape, "multi-agent", `该拆却没拆：${r.reason}`);
  assert.equal(r.basis, "parallel");
  assert.match(r.costFactor, /3.*10|3–10/);
});

await test("信息量大但无独立交付物 → subagent（不升 multi-agent）", () => {
  const r = S.decideShape({
    goal:
      "分别调研这三件事并汇总成一段结论：\n" +
      "① 这个仓库的鉴权是怎么实现的 ② 缓存层在哪里 ③ 部署脚本做了什么。\n" +
      "不要改任何文件，只要汇总结论。",
  });
  assert.equal(r.shape, "subagent", `应停在探子级，实际 ${r.shape}：${r.reason}`);
  assert.equal(r.basis, "parallel");
});

await test("判定为 multi-agent 时必须能说出依据（basis 不可为空）", () => {
  const r = S.decideShape({
    goal:
      "分别完成任务，各要落文件：\n" +
      "(1) 生成 out/a.md 写清 B+ 树结构，至少五段；\n" +
      "(2) 生成 out/b.md 写清限流算法，至少五段。",
  });
  assert.ok(["context-volume", "parallel", "specialization", "explicit-user"].includes(r.basis));
});

/* ═══════════ ④b 该拆但不带任何标注（纯启发式） ═══════════ */

/**
 * ★ 这条防的是"该拆的不拆" —— 与"不该拆的别拆"同等重要。
 *
 * 真实缺陷（2026-10-28 自审发现）：`looksWriteHeavy` 只看有没有写动词，
 * 于是"分别生成 out/redis.md 和 out/mq.md"被判成写密集 → single。
 * 但那是**两个互不重叠的文件**，根本不会冲突，而且正是多智能体
 * 最适合的场景（两个独立交付物、各自可验收）。
 *
 * 误判代价：用户要两个独立产出，系统让他一个 agent 串行写 —— 慢且
 * 与"该拆就拆"的初衷相反。
 */
await test("写两个互不重叠的文件 → 该拆，不能被判成写密集", () => {
  const r = S.decideShape({
    goal:
      "分别完成两份彼此独立的交付，每份都要真实写入文件：\n" +
      "(1) 生成 out/redis.md，说明 Redis 为什么单线程还快，至少三段；\n" +
      "(2) 生成 out/mq.md，说明消息队列为什么能削峰，至少三段。\n" +
      "两个文件都必须真实落盘。",
  });
  assert.equal(r.shape, "multi-agent", `该拆却被判 ${r.shape}：${r.reason}`);
  assert.equal(r.basis, "parallel");
});

await test("路径抽取能识别多个不重叠产物", () => {
  const paths = S.extractArtifactPaths("生成 out/redis.md 与 out/mq.md，各自至少三段");
  assert.deepEqual(paths, ["out/redis.md", "out/mq.md"]);
});

await test("写同一处（未给多个路径）仍算写密集 → 不并行", () => {
  const r = S.decideShape({
    goal: "修改 src/auth.ts 里的会话校验逻辑，把过期判断统一成一处，并修掉相关调用",
  });
  assert.equal(r.shape, "single", "改同一个文件并行会冲突");
});

/* ═══════════ ⑤ 用户显式要求 / 强制 ═══════════ */

await test("用户显式要求多智能体 → 尊重（这是 Codex 的默认触发条件）", () => {
  const r = S.decideShape({ goal: "看看这个仓库的目录结构", explicitlyRequested: true });
  assert.equal(r.shape, "multi-agent");
  assert.equal(r.basis, "explicit-user");
});

await test("显式要求但属于按工种拆 → 仍然拦下并解释", () => {
  const r = S.decideShape({
    goal: "一个 agent 写功能，另一个写测试，再一个做评审",
    explicitlyRequested: true,
  });
  assert.equal(r.shape, "single", "显式要求也不该放过已知最差的拆法");
  assert.match(r.reason, /coordination|拆法/);
});

await test("强制 peer → 照办但标出更贵且易活锁", () => {
  const r = S.decideShape({ goal: "讨论这个方案的风险", forced: "peer" });
  assert.equal(r.shape, "peer");
  assert.ok(r.rejected?.some((x) => x.shape === "multi-agent"));
});

/**
 * ★ 强制拓扑必须翻译成**合法 shape** 并带成本口径。
 *
 * 真实链路 E2E（verify-agent-shape-e2e B 段）抓到过这个缺陷：
 * 强制 `topology: "supervisor"` 时 `decideShape` 直接把拓扑名塞进
 * `shape` 字段返回 `"supervisor"` —— 那不是 ExecutionShape 的取值。
 * 前端拿它和 "single"/"multi-agent" 比较永远不等，落进未知分支，
 * 成本提示与形态标签全部消失。根因是调用点写了 `as never` 吞掉类型错误。
 */
await test("强制 supervisor → shape 是合法值 multi-agent，且带成本", () => {
  const r = S.decideShape({ goal: "生成两份报告", forced: "supervisor" });
  const legal = ["single", "subagent", "multi-agent", "peer"];
  assert.ok(legal.includes(r.shape), `shape 必须是合法形态，实际 ${JSON.stringify(r.shape)}`);
  assert.equal(r.shape, "multi-agent");
  assert.ok(r.costFactor && r.costFactor !== "-", "强制拓扑也要报成本，否则用户不知道多花几倍");
});

await test("强制 pipeline → 也翻译成 multi-agent，而不是漏出拓扑名", () => {
  const r = S.decideShape({ goal: "先搜集再汇总", forced: "pipeline" });
  const legal = ["single", "subagent", "multi-agent", "peer"];
  assert.ok(legal.includes(r.shape), `漏出了非法 shape：${JSON.stringify(r.shape)}`);
});

await test("topologyToShape 对所有拓扑都有映射（无 undefined 漏网）", () => {
  for (const t of ["supervisor", "pipeline", "peer"]) {
    const s = S.topologyToShape(t);
    assert.ok(s, `拓扑 ${t} 没有映射`);
    assert.ok(["single", "subagent", "multi-agent", "peer"].includes(s));
  }
});

/* ═══════════ ⑥ 成本口径与映射 ═══════════ */

await test("成本倍数单调递增（不能出现越重越便宜）", () => {
  const rank = { single: 0, subagent: 1, "multi-agent": 2, peer: 3 };
  const parse = (s) => Number(s.match(/[\d.]+/)[0]);
  const costs = ["single", "subagent", "multi-agent", "peer"].map((s) => ({
    s, v: parse(S.shapeCost(s)),
  }));
  for (let i = 1; i < costs.length; i += 1) {
    assert.ok(
      costs[i].v >= costs[i - 1].v,
      `成本应单调不减：${costs[i - 1].s}=${costs[i - 1].v} → ${costs[i].s}=${costs[i].v}`,
    );
  }
});

await test("single 映射到 null（明确表示「不要进多智能体入口」）", () => {
  assert.equal(S.shapeToTopology("single"), null);
  assert.equal(S.shapeToTopology("multi-agent"), "supervisor");
  assert.equal(S.shapeToTopology("peer"), "peer");
});

/* ═══════════ ⑦ 接线：判定必须真的被调用（否则全是空谈） ═══════════ */

/**
 * 纯逻辑门禁最大的盲区：函数写对了，但主进程没调用它。
 * 这里做源码级接线断言 —— 必须先剥注释，否则注释里的同名符号
 * 会让断言恒真（本仓库已踩过）。
 */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rtSrc = strip(readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8"));

await test("主进程入口真的调用了 decideShape（接线断言）", () => {
  assert.ok(/decideShape\s*\(/.test(rtSrc), "pi-runtime 必须调用形态判定");
});

await test("判为 single 时明确拒绝，而不是悄悄降级跑 1 个 worker", () => {
  assert.ok(
    /shapeDecision\.shape\s*===\s*"single"/.test(rtSrc),
    "必须有 single 分支",
  );
  /* 该分支必须 return，防止继续往下走派活逻辑。 */
  const idx = rtSrc.search(/shapeDecision\.shape\s*===\s*"single"/);
  const after = rtSrc.slice(idx, idx + 900);
  assert.ok(/return\s*\{/.test(after), "single 分支必须提前 return，不能继续派活");
});

await test("形态与成本口径回传给 UI（用户要能知道多花几倍）", () => {
  assert.ok(/shape:\s*shapeDto/.test(rtSrc), "返回值必须带 shape");
  const bridge = strip(readFileSync(path.resolve("src/bridge.ts"), "utf8"));
  assert.ok(/costFactor/.test(bridge), "前端类型要含 costFactor");
});

await test("前端不会把「不该拆」当失败重试，而是改走普通对话", () => {
  const chat = strip(readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8"));
  assert.ok(
    /r\.shape\?\.kind\s*===\s*"single"/.test(chat),
    "ChatPage 必须识别 single 并改走普通对话",
  );
  assert.ok(/rt\.send\(/.test(chat), "应真的用单智能体完成，而不是只弹提示");
});

/**
 * ★ 防旧方向复活：`looksUnderSplit` 必须**不再被调用**。
 *
 * 它是上一版"拆得太粗就打回"的实现，方向与官方反模式结论相反。
 * 保留函数是为了留住那批断言作参考，但只要有调用点，
 * 旧行为就会悄悄回来 —— 而这类回退不会报错，只会让 token 悄悄变多。
 */
await test("looksUnderSplit 已废弃，不得再被调用", () => {
  const runnerSrc = strip(readFileSync(path.resolve("electron/core/agents/runner.ts"), "utf8"));
  /* 跳过它自己的定义行，只找调用。 */
  const calls = [...runnerSrc.matchAll(/looksUnderSplit\s*\(/g)];
  assert.equal(
    calls.length,
    1,
    `应只有定义处 1 次出现，实际 ${calls.length} 次 —— 有调用点说明旧方向复活了`,
  );
  /* 且不能出现在 runner 之外的调度路径里。 */
  assert.ok(
    !/topologyWantsSplit/.test(runnerSrc),
    "topologyWantsSplit 是旧逻辑的配套函数，应已删除",
  );
});

/**
 * 打回机制仍然保留，但理由必须是"逻辑矛盾"，不是"拆得不够多"。
 */
await test("依赖不再打回，交给调度器等待前置", () => {
  const runnerSrc = strip(readFileSync(path.resolve("electron/core/agents/runner.ts"), "utf8"));
  assert.ok(
    !/parallelWithDeps\s*\(/.test(runnerSrc),
    "并行与依赖不再是矛盾：调度器会等前置完成",
  );
  assert.ok(
    /dependsOn:\s*s\.dependsOn/.test(runnerSrc),
    "计划里的 dependsOn 必须传到调度器",
  );
  assert.ok(
    !/lastErrors\s*=\s*\[under\.reason/.test(runnerSrc),
    "不该再用「拆得过粗」作为打回理由",
  );
});

console.log("\n执行形态判定门禁完成");
