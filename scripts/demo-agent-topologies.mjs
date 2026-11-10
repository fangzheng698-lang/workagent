/**
 * 三种拓扑真模型对比 demo —— 同一个目标，三种协作方式，看实际输出差异。
 *
 * ## 为什么要真模型
 *
 * 内核门禁用假 worker 验"判得对"（并发/熔断/超时确定可控）。但用户要看的是
 * **真实效果**：主管会不会真的拆活、对等节点会不会真的给不同视角、
 * 流水线会不会真的把上游产物传下去。
 *
 * 这些只有真模型能证明。假 worker 只能证明"管道通了"，证明不了"内容有价值"。
 *
 * ## 用法
 *
 *   node scripts/demo-agent-topologies.mjs              # 跑全部三种
 *   node scripts/demo-agent-topologies.mjs supervisor   # 只跑一种
 *
 * 输出会同时落盘到 `demo-out/<拓扑>.md`，便于对比阅读。
 *
 * ## 成本控制
 *
 * 每个 worker 只给很少的轮次（读完即答），总预算 3 分钟拓扑。
 * 目标选的是"需要判断但不需查外部资料"的小问题 —— 多 agent 的价值在于
 * **分工与视角**，不在于跑得久。
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/* ── 读取网关配置（与主进程同一套来源，不另造） ── */
function loadGateway() {
  const envPath = path.resolve(".env.local");
  const raw = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  const baseUrl = env.CEREBRO_LLM_BASE_URL ?? process.env.CEREBRO_LLM_BASE_URL;
  const apiKey = env.CEREBRO_LLM_API_KEY ?? process.env.CEREBRO_LLM_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error("缺少 CEREBRO_LLM_BASE_URL / CEREBRO_LLM_API_KEY（.env.local）");
  }
  return { baseUrl, apiKey, model: "deepseek-v4-flash", providerId: "baizhi" };
}

/**
 * 起一个独立 Pi session 作为 worker。
 *
 * 刻意用 SDK 直连而不是复用 PiRuntime：PiRuntime 带着主会话的
 * trace/outcomes/UI 事件通道，多开会把主对话污染得看不出来。
 * demo 只需要"发指令拿文本"这一条能力。
 */
async function makeSession({ gateway, systemPrompt, tools }) {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const { MemoryCredentialStore } = await import("./../dist-electron/plugins/enterprise/memory/memory-credential-store.js");

  const agentDir = path.join("/tmp", `cortex-demo-agent-${process.pid}`);
  fs.mkdirSync(agentDir, { recursive: true });

  const modelRuntime = await sdk.ModelRuntime.create({
    modelsPath: path.resolve("config/models.json"),
    credentials: new MemoryCredentialStore(),
    modelsStorePath: path.join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });

  /**
   * 注入凭据：必须用 `setRuntimeApiKey`。
   *
   * 之前猜过一个 `setApiKey` —— 不存在，会静默走 catch 分支，于是
   * 请求没带 key、网关 401，表现为"模型返回空"。这类错误先查 API 名。
   */
  await modelRuntime.setRuntimeApiKey(gateway.providerId, gateway.apiKey);
  /** baseUrl 由 config/models.json 的 provider 定义提供，和主进程同一份配置。 */

  const registry = new sdk.ModelRegistry(modelRuntime);
  const model = registry.find(gateway.providerId, gateway.model);
  if (!model) {
    const err = registry.getError?.() ?? "";
    throw new Error(`找不到模型 ${gateway.providerId}/${gateway.model}${err ? `（${err}）` : ""}`);
  }

  const loader = new sdk.DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir,
  });
  await loader.reload();

  const { session } = await sdk.createAgentSession({
    cwd: process.cwd(),
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: "medium",
    resourceLoader: loader,
    systemPrompt,
    tools: tools && tools.length > 0 ? tools : ["read", "ls", "grep", "find"],
  });

  return {
    async prompt(text) {
      let out = "";
      const unsub = session.subscribe((e) => {
        if (e.type === "message_delta" || e.type === "assistant_delta") {
          out += e.delta ?? "";
        }
      });
      try {
        await session.prompt(text);
      } finally {
        unsub?.();
      }
      /* 订阅拿不到增量时退回消息历史（不同 SDK 版本事件名不同）。 */
      if (!out.trim()) {
        try {
          const msgs = session.messages ?? session.getMessages?.() ?? [];
          out = msgs
            .filter((m) => m.role === "assistant")
            .map((m) => (Array.isArray(m.content)
              ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("")
              : String(m.content ?? "")))
            .join("\n");
        } catch { /* 拿不到就返回空，由调用方判失败 */ }
      }
      return out;
    },
    dispose() {
      try { session.dispose(); } catch { /* 已释放 */ }
    },
  };
}

/* ── 用真模型实现调度器要的 AgentRunner ── */
function makeRunner(id, gateway, systemPrompt, tools) {
  let session = null;
  return {
    id,
    async run({ instruction, signal }) {
      if (signal?.aborted) return { ok: false, error: "已取消" };
      try {
        if (!session) session = await makeSession({ gateway, systemPrompt, tools });
        const text = await session.prompt(instruction);
        if (!text.trim()) return { ok: false, error: "模型返回空内容" };
        return { ok: true, output: text.trim() };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },
    async dispose() {
      session?.dispose();
      session = null;
    },
  };
}

/* ── 加载内核（esbuild 转译真源码） ── */
async function loadCore() {
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-demo-"));
  const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
    .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
    .find((p) => fs.existsSync(p));

  const build = (entry, name) => {
    const out = path.join(tmp, name);
    execFileSync(esbuildBin, [
      path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
    ], { stdio: "pipe" });
    return out;
  };

  const scheduler = await import(`file://${build("electron/core/agents/scheduler.ts", "scheduler.mjs")}`);
  const prompt = await import(`file://${build("electron/core/agents/orchestrator-prompt.ts", "prompt.mjs")}`);
  const runner = await import(`file://${build("electron/core/agents/runner.ts", "runner.mjs")}`);
  return { ...scheduler, ...prompt, ...runner, tmp };
}

/* ── 主流程 ── */
const which = process.argv[2];
const goal = process.argv[3] ||
  "为一个小型团队选一个内部知识库方案，要求：能离线部署、支持中文全文检索、维护成本低。给出推荐与理由。";

const gateway = loadGateway();
const core = await loadCore();
const outDir = path.resolve("demo-out");
fs.mkdirSync(outDir, { recursive: true });

const stamp = Date.now();
const timings = [];

const save = (name, text) => {
  const f = path.join(outDir, `${name}-${stamp}.md`);
  fs.writeFileSync(f, text);
  return f;
};

const runOne = async (name) => {
  const started = Date.now();
  console.log(`\n${"═".repeat(64)}`);
  console.log(`▶ ${name}`);
  console.log("═".repeat(64));

  let body = "";

  if (name === "supervisor") {
    /* 主管出计划 → 3 个 worker 并行执行 */
    const orch = makeRunner("orchestrator", gateway, core.ORCHESTRATOR_SYSTEM_PROMPT, []);
    const planText = await orch.run({
      instruction: `${goal}\n\n请按 JSON 格式输出计划（topology 用 supervisor）。`,
    });
    await orch.dispose();

    const parsed = core.validatePlan(core.extractJson(planText.output ?? ""));
    console.log(`\n【主管计划】${parsed.ok ? "合法" : "非法：" + parsed.errors.join("；")}`);
    if (parsed.ok) {
      console.log(`  拓扑：${parsed.plan.topology}　并发：${parsed.plan.concurrency}`);
      parsed.plan.subtasks.forEach((s, i) => {
        console.log(`  ${i + 1}. ${s.title}`);
        console.log(`     指令：${s.instruction.slice(0, 90).replace(/\n/g, " ")}`);
        console.log(`     验收：${s.acceptance.join(" / ")}`);
      });

      const workers = [0, 1, 2].map((i) =>
        makeRunner(`worker-${i + 1}`, gateway, core.WORKER_TOPOLOGY_HINTS.supervisor, ["read", "ls", "write"]));

      const out = await core.runSupervisor(
        parsed.plan.subtasks.map((s) => ({
          title: s.title,
          instruction: s.instruction,
          acceptance: s.acceptance,
          /**
           * 给 write 权限 —— 主管的验收标准里明确要求 out/*.md 存在。
           *
           * 第一次跑时只给了 read/ls，结果 4/4 "成功"但一个文件都没写，
           * 每个 worker 都在开头道歉"我没权限写"。这正是
           * `checkAcceptanceFeasible` 要拦的假成功（现已拦住）。
           * demo 这里按验收标准给对应工具，让链路真的产出文件。
           */
          boundary: { allowedTools: ["read", "ls", "write"], allowedDirs: ["out", "demo-out"] },
        })),
        { orchestratorId: "orchestrator", workers, maxConcurrency: parsed.plan.concurrency },
        { traceId: `demo-sup-${stamp}`, budgetMs: 240_000 },
      );
      await Promise.all(workers.map((w) => w.dispose()));

      body = [
        `# supervisor（主管调度）`,
        ``,
        `目标：${goal}`,
        ``,
        `## 主管拆出的子任务`,
        ...parsed.plan.subtasks.map((s, i) => `${i + 1}. **${s.title}** — 验收：${s.acceptance.join(" / ")}`),
        ``,
        `## 各 worker 结果`,
        ...out.results.map((r) => [
          `### ${r.subtask.title}（${r.workerId}）${r.result.ok ? "✅" : "❌"}`,
          ``,
          r.result.ok ? (r.result.output ?? "") : `**失败**：${r.result.error}`,
          ``,
        ].join("\n")),
        `## 汇总`,
        core.summarizeResult({
          topology: "supervisor",
          done: out.results.map((r) => ({ title: r.subtask.title, ok: r.result.ok })),
          unfinished: out.skipped.map((s) => ({ title: s.subtask.title, reason: s.reason })),
        }),
      ].join("\n");

      console.log(`\n【结果】ok=${out.ok}　${out.results.filter((r) => r.result.ok).length}/${out.results.length} 成功`);
      out.results.forEach((r) => {
        console.log(`  · ${r.subtask.title}：${r.result.ok ? `${(r.result.output ?? "").slice(0, 70).replace(/\n/g, " ")}…` : `失败 ${r.result.error}`}`);
      });
    } else {
      body = `# supervisor\n\n主管计划非法：\n${parsed.errors.map((e) => `- ${e}`).join("\n")}\n\n原始输出：\n\n\`\`\`\n${(planText.output ?? "").slice(0, 1500)}\n\`\`\``;
    }
  }

  if (name === "peer") {
    /* 3 个节点就同一议题各自给判断，保留异议 */
    const peers = [0, 1, 2].map((i) =>
      makeRunner(`peer-${i + 1}`, gateway, core.WORKER_TOPOLOGY_HINTS.peer, []));
    const out = await core.runPeer(
      goal,
      { peers, maxRounds: 2, replyTimeoutMs: 90_000 },
      { traceId: `demo-peer-${stamp}`, budgetMs: 180_000 },
    );
    await Promise.all(peers.map((p) => p.dispose()));

    console.log(`\n【结果】${out.opinions.length} 个节点给出意见，异议 ${out.dissent.length} 条`);
    out.opinions.forEach((o) => {
      console.log(`  · ${o.peerId}：${o.body.slice(0, 70).replace(/\n/g, " ")}…`);
    });

    body = [
      `# peer（对等协商）`,
      ``,
      `目标：${goal}`,
      ``,
      `## 各节点意见`,
      ...out.opinions.map((o) => `### ${o.peerId}\n\n${o.body}\n`),
      `## 主责结论`,
      out.consensus.body,
      ``,
      `## 保留的异议（${out.dissent.length} 条）`,
      ...(out.dissent.length > 0 ? out.dissent.map((d) => `### ${d.peerId}\n\n${d.body}\n`) : ["无"]),
      ...(out.anomalies.length > 0 ? [`## 异常`, ...out.anomalies.map((a) => `- ${a}`)] : []),
    ].join("\n");
  }

  if (name === "pipeline") {
    /* 三段链式：上游产出显式传给下游 */
    const runner = [0, 1, 2].map((i) =>
      makeRunner(`stage-${i + 1}`, gateway, core.WORKER_TOPOLOGY_HINTS.pipeline, ["read"]));

    const stages = [
      {
        name: "列出候选方案",
        runner: runner[0],
        boundary: { allowedTools: ["read"] },
        acceptance: ["至少 3 个候选", "每个附一句定位"],
        buildInstruction: () => `${core.WORKER_TOPOLOGY_HINTS.pipeline}\n\n目标：${goal}\n\n你的任务：列出 3 个以上候选方案，每个一句话说明它适合什么场景。不要做选型。`,
      },
      {
        name: "按硬性要求筛掉",
        runner: runner[1],
        boundary: { allowedTools: [] },
        acceptance: ["逐条对照三个硬性要求", "明确淘汰哪些及原因"],
        buildInstruction: (up) => `${core.WORKER_TOPOLOGY_HINTS.pipeline}\n\n目标：${goal}\n\n【上游产出：候选方案】\n${up[0]?.output?.slice(0, 2500) ?? ""}\n\n你的任务：按"离线部署／中文全文检索／维护成本低"三个硬要求逐条筛，淘汰不合格的并说明原因。不要重新推荐方案。`,
      },
      {
        name: "出最终建议",
        runner: runner[2],
        boundary: { allowedTools: [] },
        acceptance: ["给出唯一推荐", "说明它对三个硬要求的满足情况"],
        buildInstruction: (up) => `${core.WORKER_TOPOLOGY_HINTS.pipeline}\n\n目标：${goal}\n\n${up.map((u) => `【${u.stage}】\n${u.output.slice(0, 2000)}`).join("\n\n")}\n\n你的任务：基于上面的筛选结果，给出唯一推荐 + 落地要点。不要重新列举候选。`,
      },
    ];

    const out = await core.runPipeline(stages, { traceId: `demo-pipe-${stamp}`, budgetMs: 180_000 });
    await Promise.all(runner.map((r) => r.dispose()));

    console.log(`\n【结果】ok=${out.ok}　跑了 ${out.stages.length} 段`);
    out.stages.forEach((s) => {
      console.log(`  · ${s.stage}：${s.result.ok ? `${s.durationMs}ms ${(s.result.output ?? "").slice(0, 60).replace(/\n/g, " ")}…` : `失败 ${s.result.error}`}`);
    });

    body = [
      `# pipeline（链式流水线）`,
      ``,
      `目标：${goal}`,
      ``,
      ...out.stages.flatMap((s) => [
        `## ${s.stage}（${(s.durationMs / 1000).toFixed(1)}s）${s.result.ok ? "✅" : "❌"}`,
        ``,
        s.result.ok ? (s.result.output ?? "") : `**失败**：${s.result.error}`,
        ``,
      ]),
      ...(out.haltedAt ? [`## ⚠️ 断链`, ``, `卡在「${out.haltedAt}」，后续阶段未执行。`] : []),
      ...(out.anomalies.length > 0 ? [`## 异常`, ...out.anomalies.map((a) => `- ${a}`)] : []),
    ].join("\n");
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  timings.push({ name, elapsed });
  const f = save(name, body);
  console.log(`\n耗时 ${elapsed}s　→ ${f}`);
};

const names = which ? [which] : ["supervisor", "peer", "pipeline"];
for (const n of names) {
  try {
    await runOne(n);
  } catch (e) {
    console.log(`\n❌ ${n} 失败：${e.message}`);
    timings.push({ name: n, elapsed: "FAILED" });
  }
}

console.log(`\n${"═".repeat(64)}`);
console.log("对比总览");
console.log("═".repeat(64));
for (const t of timings) {
  console.log(`  ${t.name.padEnd(12)} ${t.elapsed}s`);
}
console.log(`\n详细输出在 ${outDir}/`);
process.exit(0);
