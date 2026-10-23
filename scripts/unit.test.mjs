/**
 * 纯函数单元测试（node --test，零依赖）。
 *
 * ## 为什么只测这几块
 *
 * 这个项目的"真实性"主要靠 e2e 保证（真实窗口、真实 SDK、真实文件）。
 * 单测的价值在别处：**那些容易被写错又不报错的纯逻辑**。
 * 所以这里只挑三类：
 *
 *   1. 前缀识别（@ / / !）—— 判错会导致补全永远不弹，或误吞正常消息
 *   2. 路径守卫判定 —— 越界判断错一次就是安全事故
 *   3. 设置合并 —— 深层合并写错会让用户配置被静默重置
 *
 * 不做"渲染快照测试"：那种测试改个 class 就红，收益低、噪音大。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/* ── 1. 输入框前缀识别 ── */

/** 与 src/Composer.tsx 的 detectPrefix 保持同一份逻辑（复制而非 import：
 *  Composer 是 .tsx、依赖 React，node 直跑不了；这段逻辑足够短，值得重复）。 */
function detectPrefix(text, caret) {
  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  const line = before.slice(lineStart);
  const trimmedStart = line.replace(/^\s+/, "");
  const first = trimmedStart[0];
  if (first !== "@" && first !== "/" && first !== "!") return null;
  const rest = trimmedStart.slice(1);
  if (first !== "!" && /\s/.test(rest)) return null;
  return { prefix: first, query: rest };
}

test("前缀识别：行首 @ 触发文件补全", () => {
  assert.deepEqual(detectPrefix("@", 1), { prefix: "@", query: "" });
  assert.deepEqual(detectPrefix("@src/a", 6), { prefix: "@", query: "src/a" });
});

test("前缀识别：@ 后已有空格则不触发（前缀已结束）", () => {
  assert.equal(detectPrefix("@src/a.ts 这个文件", 16), null);
});

test("前缀识别：句中 @ 不触发（只在行首）", () => {
  assert.equal(detectPrefix("看下 @src", 7), null);
});

test("前缀识别：多行时只看光标所在行", () => {
  // 第二行行首的 @ 应该触发
  assert.deepEqual(detectPrefix("第一行\n@b", 6), { prefix: "@", query: "b" });
  // 第一行有内容、第二行也是普通文字
  assert.equal(detectPrefix("第一行\n普通文字", 8), null);
});

test("前缀识别：! 允许带空格（整行是命令）", () => {
  assert.deepEqual(detectPrefix("!ls -la", 7), { prefix: "!", query: "ls -la" });
});

test("前缀识别：前导空白不影响识别", () => {
  assert.deepEqual(detectPrefix("   @x", 5), { prefix: "@", query: "x" });
});

test("前缀识别：普通消息不触发", () => {
  assert.equal(detectPrefix("帮我改个 bug", 6), null);
  assert.equal(detectPrefix("", 0), null);
});

/* ── 2. 路径守卫判定 ── */

/**
 * 与 electron/cerebro/path-guard.ts 的规则对齐：
 *   · 相对路径含 .. 逃逸 → block
 *   · 绝对路径落在会话目录内 → pass
 *   · 绝对路径落在会话目录外 → block
 *   · 无 path 参数的写操作 → 视为当前目录
 * 这里用纯字符串规则复刻，验证"判据本身"是否正确。
 */
function decidePathKind(input, sessionDir) {
  const raw = typeof input.path === "string" ? input.path : "";
  if (!raw) return "pass";
  if (!raw.startsWith("/")) {
    // 相对路径：规范化后不能跳出 sessionDir
    const parts = raw.split("/");
    let depth = 0;
    for (const p of parts) {
      if (p === "..") depth -= 1;
      else if (p && p !== ".") depth += 1;
      if (depth < 0) return "block";
    }
    return "pass";
  }
  const norm = raw.replace(/\/+/g, "/");
  return norm === sessionDir || norm.startsWith(`${sessionDir}/`) ? "pass" : "block";
}

const SESSION = "/Users/qz/CerebroWorkspace/tenant-east-gov/_conversations/c1";

test("路径守卫：会话内相对路径放行", () => {
  assert.equal(decidePathKind({ path: "notes.md" }, SESSION), "pass");
  assert.equal(decidePathKind({ path: "src/a/b.ts" }, SESSION), "pass");
});

test("路径守卫：相对路径逃逸拦截", () => {
  assert.equal(decidePathKind({ path: "../escape.md" }, SESSION), "block");
  assert.equal(decidePathKind({ path: "a/../../b" }, SESSION), "block");
});

test("路径守卫：绝对路径在会话内放行", () => {
  assert.equal(decidePathKind({ path: `${SESSION}/x.md` }, SESSION), "pass");
  assert.equal(decidePathKind({ path: SESSION }, SESSION), "pass");
});

test("路径守卫：绝对路径越界拦截", () => {
  assert.equal(decidePathKind({ path: "/etc/passwd" }, SESSION), "block");
  assert.equal(decidePathKind({ path: "/Users/qz/.ssh/id_rsa" }, SESSION), "block");
  // 前缀相似但不能误判为内部
  assert.equal(decidePathKind({ path: `${SESSION}-evil/x` }, SESSION), "block");
});

test("路径守卫：无 path 参数视为当前目录", () => {
  assert.equal(decidePathKind({}, SESSION), "pass");
});

/* ── 3. 设置深层合并 ── */

/** 与 settings-store 的 merge 行为对齐：只覆盖提供的键，未提供的保持原值。 */
function mergeSettings(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && typeof out[k] === "object" && out[k]) {
      out[k] = { ...out[k], ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

const BASE = {
  tenantId: "tenant-east-gov",
  trust: "partial",
  agents: [{ id: "a", name: "A" }],
  ui: { navOpen: true, inspectorOpen: true, compact: false },
};

test("设置合并：只改 ui.navOpen，不影响 ui 其它字段", () => {
  const r = mergeSettings(BASE, { ui: { navOpen: false } });
  assert.equal(r.ui.navOpen, false);
  assert.equal(r.ui.inspectorOpen, true);
  assert.equal(r.ui.compact, false);
  assert.equal(r.trust, "partial");
});

test("设置合并：未提供的键保持原值", () => {
  const r = mergeSettings(BASE, { trust: "full" });
  assert.equal(r.trust, "full");
  assert.equal(r.tenantId, "tenant-east-gov");
  assert.deepEqual(r.agents, BASE.agents);
});

test("设置合并：数组整体替换而不是逐项合并", () => {
  const r = mergeSettings(BASE, { agents: [{ id: "b", name: "B" }] });
  assert.equal(r.agents.length, 1);
  assert.equal(r.agents[0].id, "b");
});

test("设置合并：undefined 不覆盖已有值", () => {
  const r = mergeSettings(BASE, { trust: undefined });
  assert.equal(r.trust, "partial");
});

test("设置合并：不改动传入的原对象", () => {
  mergeSettings(BASE, { ui: { navOpen: false } });
  assert.equal(BASE.ui.navOpen, true, "base 被意外修改");
});

/* ── 4. 多层记忆萃取（electron/memory-ops.ts 的编译产物） ──
 *
 * 为什么测编译产物而不是源码：node --test 跑不了 .ts，而这条链路的价值
 * 恰恰在"解析 + 合并"容易静默写错（不报错、只是悄悄丢记忆）。
 * 跑测试前先 `tsc -b tsconfig.electron.json`（已写进 npm test）。
 */
const {
  buildExtractPrompt,
  parseMemoryDiff,
  applyMemoryOps,
  splitBullets,
  shouldExtract,
  PERSISTED_LAYERS,
} = await import("../dist-electron/memory-ops.js");

test("萃取提示词：带上现有记忆并禁止散文输出", () => {
  const p = buildExtractPrompt({ transcript: "user: 用 vite", semantic: "- a", user: "- b" });
  assert.match(p, /用 vite/);
  assert.match(p, /只输出 diff/);
  assert.match(p, /NONE/);
});

test("解析：行式 ADD / UPDATE / DELETE", () => {
  const ops = parseMemoryDiff(
    "ADD semantic: 用 vite\nUPDATE user: 0=偏好中文\nDELETE semantic: 1",
  );
  assert.equal(ops.length, 3);
  assert.equal(ops[0].op, "ADD");
  assert.equal(ops[0].layer, "semantic");
  assert.equal(ops[1].op, "UPDATE");
  assert.equal(ops[1].target, "0");
  assert.equal(ops[1].text, "偏好中文");
  assert.equal(ops[2].op, "DELETE");
});

test("解析：JSON 数组也可以", () => {
  const ops = parseMemoryDiff('[{"op":"ADD","layer":"user","text":"角色是 PM"}]');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].layer, "user");
});

test("解析：NONE / 空 / 垃圾一律返回空（fail-open）", () => {
  assert.deepEqual(parseMemoryDiff("NONE"), []);
  assert.deepEqual(parseMemoryDiff(""), []);
  assert.deepEqual(parseMemoryDiff(undefined), []);
  assert.deepEqual(parseMemoryDiff("抱歉，我无法完成这个请求"), []);
});

test("应用：ADD 追加条目并保留标题", () => {
  const r = applyMemoryOps("# 记忆\n- 旧", [{ op: "ADD", layer: "semantic", text: "新" }], "semantic");
  assert.equal(r.applied.length, 1);
  assert.deepEqual(splitBullets(r.text).bullets, ["旧", "新"]);
  assert.ok(r.text.startsWith("# 记忆"));
});

test("应用：只处理本层，别层的操作被忽略", () => {
  const r = applyMemoryOps("- 旧", [{ op: "ADD", layer: "user", text: "x" }], "semantic");
  assert.equal(r.applied.length, 0);
});

test("应用：UPDATE 按序号替换", () => {
  const r = applyMemoryOps("- a\n- b", [{ op: "UPDATE", layer: "semantic", target: "1", text: "B" }], "semantic");
  assert.deepEqual(splitBullets(r.text).bullets, ["a", "B"]);
});

test("应用：DELETE 按序号删除", () => {
  const r = applyMemoryOps("- a\n- b\n- c", [{ op: "DELETE", layer: "semantic", target: "1" }], "semantic");
  assert.deepEqual(splitBullets(r.text).bullets, ["a", "c"]);
});

test("应用：重复 ADD 被跳过", () => {
  const r = applyMemoryOps("- 同", [{ op: "ADD", layer: "semantic", text: "同" }], "semantic");
  assert.equal(r.applied.length, 0);
  assert.equal(r.skipped[0].reason, "duplicate");
});

test("应用：找不到目标就跳过而不是崩", () => {
  const r = applyMemoryOps("- a", [{ op: "DELETE", layer: "semantic", target: "9" }], "semantic");
  assert.equal(r.skipped[0].reason, "no-target");
});

test("应用：16KB 上限生效", () => {
  const r = applyMemoryOps("x".repeat(16 * 1024), [{ op: "ADD", layer: "semantic", text: "y".repeat(200) }], "semantic");
  assert.equal(r.applied.length, 0);
  assert.equal(r.skipped[0].reason, "size-cap");
});

test("只有 semantic / user 会被落盘", () => {
  assert.ok(PERSISTED_LAYERS.has("semantic"));
  assert.ok(PERSISTED_LAYERS.has("user"));
  assert.ok(!PERSISTED_LAYERS.has("working"));
  assert.ok(!PERSISTED_LAYERS.has("episodic"));
});

test("节流：每 N 轮才萃取一次", () => {
  assert.equal(shouldExtract({ turn: 1, lastExtractedTurn: -1 }), true);
  assert.equal(shouldExtract({ turn: 2, lastExtractedTurn: 1 }), false);
  assert.equal(shouldExtract({ turn: 4, lastExtractedTurn: 1 }), true);
});

/* ── 5. 工具分类与审批策略（electron/cerebro/tool-policy.ts） ──
 *
 * 这组测试守的是**安全契约**：未知工具不得默认放行。
 * 一旦有人把 fail-closed 改回 fail-open，这里必须变红。
 */
const {
  parseMcpName, classifySource, capabilityOf, classifyTool,
  decideGate, groupTools, canAutoMatch, parseExposure,
} = await import("../dist-electron/cerebro/tool-policy.js");

test("MCP 名字解析：mcp__server__tool", () => {
  assert.deepEqual(parseMcpName("mcp__postgres__query"), { server: "postgres", tool: "query" });
  assert.equal(parseMcpName("read"), null);
  assert.equal(parseMcpName("mcp__nope"), null);
  assert.equal(parseMcpName("mcp____x"), null);
});

test("来源分类：内置 / 连接器 / MCP / 自定义", () => {
  assert.equal(classifySource("read").source, "builtin");
  assert.equal(classifySource("bash").source, "builtin");
  assert.equal(classifySource("fetch").source, "connector");
  const mcp = classifySource("mcp__docs__search");
  assert.equal(mcp.source, "mcp");
  assert.equal(mcp.server, "docs");
  // 认不出来的一律算自定义（危险方向才对）
  assert.equal(classifySource("some_unknown_tool").source, "custom");
});

test("MCP 资源工具归到 mcp", () => {
  assert.equal(classifySource("list_mcp_resources").source, "mcp");
});

test("能力判定：destructive 优先于 readOnly（矛盾声明按更危险）", () => {
  assert.equal(capabilityOf({ destructiveHint: true, readOnlyHint: true }), "destructive");
  assert.equal(capabilityOf({ readOnlyHint: true }), "readonly");
  assert.equal(capabilityOf({}), "additive");
  assert.equal(capabilityOf(undefined), "additive");
});

test("暴露解析：未知按 hidden（最保守）", () => {
  assert.equal(parseExposure("direct"), "direct");
  assert.equal(parseExposure("model-only"), "direct");
  assert.equal(parseExposure("deferred"), "deferred");
  assert.equal(parseExposure("bogus"), "hidden");
  assert.equal(parseExposure(undefined), "hidden");
});

/* ★ 这组是核心安全断言：未知工具绝不能默认放行 */
test("fail-closed：未知工具必须走审批，不能放行", () => {
  const unknown = classifyTool({ name: "totally_made_up_tool" });
  assert.equal(unknown.source, "custom");
  assert.equal(unknown.capability, "additive");
  const d = decideGate({ tool: unknown, trust: "partial" });
  assert.equal(d.action, "approve", "未知工具被放行了 —— fail-closed 被破坏");
});

test("fail-closed：未声明只读的 MCP 工具走审批", () => {
  const t = classifyTool({ name: "mcp__db__exec" });
  const d = decideGate({ tool: t, trust: "partial" });
  assert.equal(d.action, "approve");
});

test("只读且不出网的工具免审批", () => {
  const t = classifyTool({ name: "read", isolated: true });
  assert.equal(t.capability, "readonly");
  assert.equal(decideGate({ tool: t, trust: "partial" }).action, "allow");
});

test("破坏性但路径已隔离（内置 write/edit）免审批", () => {
  const t = classifyTool({ name: "write", isolated: true });
  assert.equal(t.capability, "destructive");
  assert.equal(t.isolated, true);
  assert.equal(decideGate({ tool: t, trust: "partial" }).action, "allow");
});

test("破坏性且未隔离（bash）必须审批", () => {
  const t = classifyTool({ name: "bash" });
  assert.equal(t.capability, "destructive");
  assert.equal(t.isolated, false);
  assert.equal(decideGate({ tool: t, trust: "partial" }).action, "approve");
});

test("MCP 破坏性工具永不被判为 isolated（即使参数里有 path）", () => {
  const t = classifyTool({
    name: "mcp__fs__remove",
    annotations: { destructiveHint: true },
    isolated: true, // 故意传 true，验证分类器不采信
  });
  assert.equal(t.source, "mcp");
  assert.equal(t.isolated, false, "MCP 工具被误判为已隔离 —— 会绕过审批");
  assert.equal(decideGate({ tool: t, trust: "partial" }).action, "approve");
});

test("出网只读工具仍需审批", () => {
  const t = classifyTool({ name: "fetch" });
  assert.equal(t.capability, "readonly");
  assert.equal(t.openWorld, true);
  assert.equal(decideGate({ tool: t, trust: "partial" }).action, "approve");
});

test("full 信任放行但理由可追溯", () => {
  const t = classifyTool({ name: "mcp__db__exec" });
  const d = decideGate({ tool: t, trust: "full" });
  assert.equal(d.action, "allow");
  assert.match(d.reason, /完全信任/);
});

test("会话内已授权则放行", () => {
  const t = classifyTool({ name: "bash" });
  assert.equal(decideGate({ tool: t, trust: "partial", sessionAllowed: true }).action, "allow");
});

test("分组：按 内置→连接器→MCP→自定义 排序，MCP 再按 server 分", () => {
  const tools = [
    classifyTool({ name: "mcp__b__x" }),
    classifyTool({ name: "read", isolated: true }),
    classifyTool({ name: "fetch" }),
    classifyTool({ name: "mcp__a__y" }),
    classifyTool({ name: "custom_thing" }),
  ];
  const groups = groupTools(tools);
  assert.deepEqual(groups.map((g) => g.source), ["builtin", "connector", "mcp", "custom"]);
  const mcp = groups.find((g) => g.source === "mcp");
  assert.equal(mcp.servers.length, 2);
  assert.deepEqual(mcp.servers.map((s) => s.server), ["a", "b"]);
});

test("自动匹配准入：破坏性与出网工具不可自动挑中", () => {
  assert.equal(canAutoMatch(classifyTool({ name: "read", isolated: true })), true);
  assert.equal(canAutoMatch(classifyTool({ name: "bash" })), false);
  assert.equal(canAutoMatch(classifyTool({ name: "fetch" })), false);
  assert.equal(canAutoMatch(classifyTool({ name: "mcp__x__del", annotations: { destructiveHint: true } })), false);
});
