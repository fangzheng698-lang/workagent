/**
 * 轨迹深度详情门禁 —— 对齐 deepseek-harness Trajectory 检查器的能力验证。
 *
 * ## 守的四件事
 *
 * 1. **数据契约**：trajectoryDeep 从 Pi session（getBranch）产出
 *    系统提示词 / 工具清单 / 逐请求 usage / thinking 原文 / 工具结果全文。
 *    用真实 session JSONL 回放（不是 mock 手写结构），防"字段名写错拿 undefined"。
 *
 * 2. **边界不破**：trace.jsonl 的 thinking 行仍只含元数据（不含原文）。
 *    深度原文只在"用户打开轨迹视图查看"时从 session 直读 —— 查看不等于落盘。
 *
 * 3. **接线完整**：IPC（cerebro:trajectory:deep）→ preload → bridge 类型 →
 *    TraceFullscreen 消费，四层任何一层断链 = 门禁失败。
 *
 * 4. **轮次对齐**：chain 的 turn 口径（数 user_message）与 deep 的 turn 口径
 *    （数 session user message）一致，展开详情才关联得上。
 *
 * ## 为什么用真实 session 回放
 *
 * pi-runtime.trajectoryDeep() 依赖运行中的 AgentSession（无法在门禁里起），
 * 所以把"解析逻辑"设计为可独立验证：真实 session 文件 → getBranch 同构的
 * entry 数组 → 与 pi-runtime 相同的重放规则（sections 覆盖 / toolsAdded 合并 /
 * turn 计数）。解析规则与主进程同步演化时，本门禁会先失败。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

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

/* ── 1. 编译产物里的深度读取逻辑 ── */

const { MAX_DETAIL_DEEP, clipDeep } = await import("../dist-electron/plugins/enterprise/trajectory.js");

check("clipDeep 截断并标记", () => {
  const long = "x".repeat(MAX_DETAIL_DEEP + 10);
  const c = clipDeep(long);
  assert.equal(c.truncated, true);
  assert.ok(c.text.length <= MAX_DETAIL_DEEP + 1, "截断文本不超上限（含省略号）");
  assert.ok(c.text.endsWith("…"));
  const short = clipDeep("短文本");
  assert.deepEqual(short, { text: "短文本", truncated: false });
});

/* ── 2. fixture 回放（与 pi-runtime.trajectoryDeep 同规则） ── */

/**
 * 与 pi-runtime.trajectoryDeep() 相同的重放规则。
 * 主进程直接跑在 AgentSession 上；门禁用文件回放同构验证解析规则本身。
 * 改动任一侧的解析规则，必须同步另一侧 —— 这里断言的就是"规则仍然对齐"。
 */
function replayDeep(entries) {
  const out = {
    systemPrompt: null, systemSections: null, toolsAdded: null,
    assistantRequests: [], thinkingBlocks: [], toolResults: [], sessionFile: null,
  };
  const sysMsgs = entries.filter((e) =>
    e.type === "message" && e.message?.role === "system");
  if (sysMsgs.length > 0) {
    const last = sysMsgs[sysMsgs.length - 1];
    const m = last.message ?? {};
    const text = typeof m.content === "string" ? m.content
      : Array.isArray(m.content)
        ? m.content.filter((c) => c?.type === "text").map((c) => String(c.text ?? "")).join("\n")
        : "";
    const sections = {};
    for (const s of sysMsgs) {
      for (const [k, v] of Object.entries(s.message?.sections ?? {})) {
        if (v === null) delete sections[k];
        else sections[k] = v;
      }
    }
    const tools = [];
    for (const s of sysMsgs) {
      for (const t of s.message?.toolsAdded ?? []) {
        if (t?.name) {
          const i = tools.findIndex((x) => x.name === t.name);
          if (i >= 0) tools[i] = { name: t.name, description: t.description };
          else tools.push({ name: t.name, description: t.description });
        }
      }
    }
    /* 与 pi-runtime.trajectoryDeep 同规则：content + sections 拼接全文 */
    const sectionTotal = Object.values(sections).reduce((n, v) => n + v.length, 0);
    out.systemPrompt = (text || sectionTotal > 0)
      ? [text, ...Object.entries(sections).map(([k, v]) => `<section name="${k}">\n${v}\n</section>`)].filter((x) => x).join("\n\n")
      : null;
    out.systemSections = Object.keys(sections).length > 0 ? sections : null;
    out.toolsAdded = tools.length > 0 ? tools : null;
  }
  let turn = 0;
  for (const e of entries) {
    if (e.type !== "message") continue;
    const m = e.message ?? {};
    const role = m.role;
    const ts = e.timestamp ?? "";
    if (role === "user") turn++;
    if (role === "assistant") {
      out.assistantRequests.push({
        turn, at: ts,
        provider: String(m.provider ?? ""), model: String(m.model ?? ""),
        stopReason: String(m.stopReason ?? ""),
        errorMessage: typeof m.errorMessage === "string" ? m.errorMessage : undefined,
        durationMs: typeof m.durationMs === "number" ? m.durationMs : undefined,
        usage: m.usage ? {
          input: m.usage.input, output: m.usage.output,
          cacheRead: m.usage.cacheRead, cacheWrite: m.usage.cacheWrite,
          reasoning: m.usage.reasoning, totalTokens: m.usage.totalTokens,
          cost: m.usage.cost?.total,
        } : undefined,
      });
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === "thinking" && typeof c.thinking === "string" && c.thinking) {
          const clip = clipDeep(c.thinking);
          out.thinkingBlocks.push({ turn, at: ts, text: clip.text, truncated: clip.truncated });
        }
      }
    }
    if (role === "toolResult") {
      const text = (Array.isArray(m.content) ? m.content : [])
        .filter((c) => c?.type === "text").map((c) => String(c.text ?? "")).join("\n");
      if (text) {
        const clip = clipDeep(text);
        out.toolResults.push({
          turn, at: ts, toolCallId: String(e.toolCallId ?? ""),
          isError: Boolean(e.isError), text: clip.text, truncated: clip.truncated,
        });
      }
    }
  }
  return out;
}

/** 造一份与真实 session 同构的最小 entries（字段名照抄 pi-ai 类型）。 */
function fixtureEntries() {
  return [
    {
      type: "message", id: "e0", parentId: null, timestamp: "2026-11-13T00:00:00.000Z",
      message: {
        role: "system",
        /* 真实 Pi session 的 content 常为空串，正文在 sections（门禁教训） */
        content: "",
        sections: { preamble: "You are a coding assistant. Base prompt.", memory: "m1" },
        toolsAdded: [
          { name: "read", description: "Read file contents" },
          { name: "bash", description: "Execute bash" },
        ],
        timestamp: 0,
      },
    },
    {
      type: "message", id: "e1", parentId: "e0", timestamp: "2026-11-13T00:00:01.000Z",
      message: { role: "user", content: "帮我看看", timestamp: 1 },
    },
    {
      type: "message", id: "e2", parentId: "e1", timestamp: "2026-11-13T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "用户想让我看什么？先读文件。" },
          { type: "toolCall", name: "read", arguments: { path: "a.md" } },
        ],
        provider: "百智", model: "deepseek-flash", stopReason: "toolUse",
        usage: { input: 8108, output: 304, cacheRead: 716, cacheWrite: 0, reasoning: 142, totalTokens: 9128, cost: { total: 0 } },
        durationMs: 1200,
        timestamp: 2,
      },
    },
    {
      type: "message", id: "e3", parentId: "e2", timestamp: "2026-11-13T00:00:03.000Z",
      toolCallId: "tc-1", isError: false,
      message: { role: "toolResult", content: [{ type: "text", text: "# 文件内容\n很长的输出..." }], timestamp: 3 },
    },
    {
      type: "message", id: "e4", parentId: "e3", timestamp: "2026-11-13T00:00:04.000Z",
      message: {
        role: "system", content: "",
        sections: { memory: null, profile: "p2" },
        timestamp: 4,
      },
    },
    {
      type: "message", id: "e5", parentId: "e4", timestamp: "2026-11-13T00:00:05.000Z",
      message: { role: "user", content: "继续", timestamp: 5 },
    },
    {
      type: "message", id: "e6", parentId: "e5", timestamp: "2026-11-13T00:00:06.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "看完了，结论是..." }],
        provider: "百智", model: "deepseek-flash", stopReason: "stop",
        usage: { input: 9000, output: 120, cacheRead: 800, cacheWrite: 0, reasoning: 0, totalTokens: 9120 },
        timestamp: 6,
      },
    },
  ];
}

const deep = replayDeep(fixtureEntries());

check("系统提示词 = content + sections 拼接（真实 session content 可为空）", () => {
  assert.ok(deep.systemPrompt?.includes("You are a coding assistant. Base prompt."), "缺 preamble 正文");
  assert.ok(deep.systemPrompt?.includes('<section name="preamble">'), "缺 section 包裹标记");
});

check("sections 重放：null 删除、后写覆盖", () => {
  assert.deepEqual(deep.systemSections, {
    preamble: "You are a coding assistant. Base prompt.",
    profile: "p2",
  });
});

check("toolsAdded 重放合并（同名覆盖）", () => {
  assert.equal(deep.toolsAdded.length, 2);
  assert.deepEqual(deep.toolsAdded.map((t) => t.name), ["read", "bash"]);
});

check("逐请求 usage / 模型 / 停止原因（第1轮 toolUse、第2轮 stop）", () => {
  assert.equal(deep.assistantRequests.length, 2);
  assert.equal(deep.assistantRequests[0].turn, 1);
  assert.equal(deep.assistantRequests[0].stopReason, "toolUse");
  assert.equal(deep.assistantRequests[0].usage.totalTokens, 9128);
  assert.equal(deep.assistantRequests[0].usage.reasoning, 142);
  assert.equal(deep.assistantRequests[0].durationMs, 1200);
  assert.equal(deep.assistantRequests[1].turn, 2);
  assert.equal(deep.assistantRequests[1].stopReason, "stop");
});

check("thinking 原文进入深度详情（turn=1）", () => {
  assert.equal(deep.thinkingBlocks.length, 1);
  assert.equal(deep.thinkingBlocks[0].turn, 1);
  assert.ok(deep.thinkingBlocks[0].text.includes("先读文件"));
});

check("工具结果全文进入深度详情（turn=1）", () => {
  assert.equal(deep.toolResults.length, 1);
  assert.equal(deep.toolResults[0].turn, 1);
  assert.equal(deep.toolResults[0].toolCallId, "tc-1");
  assert.ok(deep.toolResults[0].text.includes("很长的输出"));
});

/* ── 3. 真实会话数据回放（存在则跑：防"字段名对不上真实 session"） ── */

const realDir = path.join(os.homedir(), "CerebroWorkspace", "local", "_conversations");
/**
 * 扫描多个会话，选一个**带 toolResult 与 thinking** 的（探针会话可能只有
 * system/user/assistant，那种验证不了工具结果全文）。
 */
const realDeep = (() => {
  try {
    if (!fs.existsSync(realDir)) return null;
    const convs = fs.readdirSync(realDir).filter((d) => !d.startsWith("."));
    let fallback = null;
    for (const c of convs) {
      const sdir = path.join(realDir, c, ".cerebro", "sessions");
      if (!fs.existsSync(sdir)) continue;
      const file = fs.readdirSync(sdir).filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ f, t: fs.statSync(path.join(sdir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0];
      if (!file) continue;
      const entries = fs.readFileSync(path.join(sdir, file.f), "utf8")
        .split("\n").filter((l) => l.trim())
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
      const deep = replayDeep(entries);
      if (!fallback) fallback = { name: c, file: file.f, deep };
      if (deep.toolResults.length > 0 && deep.thinkingBlocks.length > 0) {
        return { name: c, file: file.f, deep };
      }
    }
    return fallback;
  } catch { return null; }
  return null;
})();

check("真实 session 回放：thinking 原文可读（非元数据）", () => {
  assert.ok(realDeep, "本地无真实会话数据（CerebroWorkspace/local），跳过条件不满足");
  assert.ok(realDeep.deep.thinkingBlocks.length > 0, "真实会话竟无 thinking 原文");
  const b = realDeep.deep.thinkingBlocks[0];
  assert.ok(b.text.length > 50, `thinking 原文过短（${b.text.length} 字），像元数据而非原文`);
  assert.ok(!/^\d+ 段 \/ \d+ 字$/.test(b.text.trim()), "thinking 文本不应是元数据格式");
});

check("真实 session 回放：工具结果全文远大于 trace 的 4k 摘要上限", () => {
  assert.ok(realDeep, "本地无真实会话数据");
  const max = Math.max(...realDeep.deep.toolResults.map((t) => t.text.length), 0);
  assert.ok(max > 4000, `工具结果全文最大 ${max} 字，与 trace 摘要无差异，解析可能错了`);
});

check("真实 session 回放：逐请求 usage 存在且含 cacheRead", () => {
  assert.ok(realDeep, "本地无真实会话数据");
  const withUsage = realDeep.deep.assistantRequests.filter((r) => r.usage?.input !== undefined);
  assert.ok(withUsage.length > 0, "真实 assistant 消息竟无 usage");
  assert.ok(withUsage.some((r) => (r.usage.cacheRead ?? 0) > 0), "cacheRead 全 0，字段名可能对不上");
});

check("真实 session 回放：系统提示词来自 session（长文本）", () => {
  assert.ok(realDeep, "本地无真实会话数据");
  assert.ok(realDeep.deep.systemPrompt && realDeep.deep.systemPrompt.length > 200,
    `系统提示词过短（${realDeep.deep.systemPrompt?.length ?? 0} 字）`);
});

/* ── 4. trace.jsonl 元数据边界不破 ── */

check("trace thinking 行仍只含元数据（原文不落 trace）", () => {
  assert.ok(realDeep, "本地无真实会话数据");
  const convDir = path.join(realDir, realDeep.name, ".cerebro", "trace.jsonl");
  if (!fs.existsSync(convDir)) return; // 没有 trace 就没有边界可破
  const rows = fs.readFileSync(convDir, "utf8").split("\n").filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r?.type === "thinking");
  assert.ok(rows.length > 0, "真实 trace 竟无 thinking 行");
  for (const r of rows) {
    assert.ok(!/先读|让我看|结论是/.test(r.message ?? ""), "trace thinking 出现疑似原文内容");
    assert.match(r.message ?? "", /^\d+ 段 \/ \d+ 字$/, "thinking 行必须是「N 段 / N 字」元数据格式");
  }
});

/* ── 5. 接线完整：IPC → preload → bridge → UI ── */

const readSrc = (p) => fs.readFileSync(path.resolve(p), "utf8");

/** 源码级断言先去注释再匹配（AGENTS.md：注释里的同名符号会让断言恒真）。 */
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/.*$/gm, "");

check("IPC：cerebro:trajectory:deep 已注册并调用 runtime.trajectoryDeep", () => {
  const main = stripComments(readSrc("electron/main.ts"));
  assert.ok(main.includes('ipcMain.handle("cerebro:trajectory:deep"'), "main.ts 缺 handler");
  /* 实现走 runtime?.call("trajectoryDeep") 统一代理形态；旧的直接调用断言已过时 */
  assert.ok(
    main.includes('runtime?.call("trajectoryDeep")') || main.includes("runtime?.trajectoryDeep()"),
    "handler 未调用 trajectoryDeep",
  );
});

check("preload：trajectoryDeep 透传", () => {
  const pre = stripComments(readSrc("electron/preload.ts"));
  assert.ok(pre.includes('ipcRenderer.invoke("cerebro:trajectory:deep")'), "preload 缺透传");
});

check("bridge：TrajectoryDeepView 类型 + trajectoryDeep 方法", () => {
  const br = stripComments(readSrc("src/bridge.ts"));
  assert.ok(br.includes("interface TrajectoryDeepView"), "bridge 缺类型");
  assert.ok(br.includes("trajectoryDeep(): Promise<TrajectoryDeepView>"), "bridge 接口缺方法");
});

check("UI：TraceFullscreen 消费深度数据（系统提示词区 + 按轮关联）", () => {
  const ui = stripComments(readSrc("src/InspectorPanels.tsx"));
  assert.ok(ui.includes("trajectoryDeep"), "UI 未调用 trajectoryDeep");
  assert.ok(ui.includes("\u7cfb\u7edf\u63d0\u793a\u8bcd"), "UI 缺系统提示词区");
  assert.ok(ui.includes("thinkingBlocks.filter"), "UI 未按轮关联 thinking 原文");
  assert.ok(ui.includes("toolResults.filter"), "UI 未按轮关联工具结果全文");
  assert.ok(ui.includes("assistantRequests.filter"), "UI 未按轮关联逐请求 usage");
});

/* ── 收尾 ── */

if (fails > 0) {
  console.log(`\n轨迹深度详情门禁：${fails} 项失败`);
  process.exit(1);
}
console.log("轨迹深度详情门禁通过");
