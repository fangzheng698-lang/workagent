/**
 * 会话自治度策略门禁（Permission Layer）。
 *
 * ## 为什么单独一个脚本而不并进 verify-turn.mjs
 *
 * verify-turn.mjs 是共享文件（多会话并行改同一仓库）。策略门禁自成
 * 一体，独立脚本避免和别人抢同一个文件的 diff。
 *
 * ## 守的四条规则
 *
 * 1. 不认识的工具 → 恒为 ask（"没见过所以放行"是后门）
 * 2. external 标志优先于工具名（会话外 write 比会话内 write 严重）
 * 3. 没有任何预设自动放行 external；存储被篡改成 allow 也不认
 * 4. deny 是策略的合法输出（不是只有 UI 能拒）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-perm-"));
const load = (rel) => {
  const out = path.join(tmpDir, path.basename(rel).replace(/\.ts$/, ".mjs"));
  execFileSync(esbuildBin, [path.resolve(rel), "--bundle", "--format=esm", `--outfile=${out}`], {
    stdio: "pipe",
  });
  return import(pathToFileURL(out).href);
};

const perm = await load("src/permission.ts");
const { AUTONOMY_PRESETS, DEFAULT_POLICY } = perm;

/* ══════════════ ① 分类 ══════════════ */

check("classifyRequest：shell 类归 exec", () => {
  for (const t of ["bash", "Bash", "powershell", "pwsh", "sh", "zsh", "cmd"]) {
    assert.equal(perm.classifyRequest({ tool: t, target: "ls" }), "exec", `${t} 应归 exec`);
  }
});

check("classifyRequest：写类归 write", () => {
  for (const t of ["write", "edit", "patch", "str_replace", "multiedit"]) {
    assert.equal(perm.classifyRequest({ tool: t, target: "/x" }), "write", `${t} 应归 write`);
  }
});

check("classifyRequest：只读类归 read", () => {
  for (const t of ["read", "ls", "glob", "grep", "find", "cat", "view"]) {
    assert.equal(perm.classifyRequest({ tool: t, target: "/x" }), "read", `${t} 应归 read`);
  }
});

check("★ classifyRequest：不认识的工具归 unknown（不放行）", () => {
  assert.equal(perm.classifyRequest({ tool: "mcp__foo__bar", target: "x" }), "unknown");
  assert.equal(perm.classifyRequest({ tool: "", target: "x" }), "unknown");
});

check("★ classifyRequest：external 优先于工具名", () => {
  /* write 指向会话外 → external，不能因为工具名叫 write 降类 */
  assert.equal(perm.classifyRequest({ tool: "write", target: "~/x", external: true }), "external");
  assert.equal(perm.classifyRequest({ tool: "bash", target: "~/x", external: true }), "external");
});

/* ══════════════ ② 策略查询 ══════════════ */

check("★ policyLevel：unknown 恒为 ask，无视任何预设", () => {
  for (const p of AUTONOMY_PRESETS) {
    assert.equal(perm.policyLevel(p.policy, "unknown"), "ask", `${p.id} 下 unknown 也必须问`);
  }
});

check("policyLevel：四类按策略表走", () => {
  const p = { read: "allow", write: "allow", exec: "ask", external: "ask" };
  assert.equal(perm.policyLevel(p, "read"), "allow");
  assert.equal(perm.policyLevel(p, "write"), "allow");
  assert.equal(perm.policyLevel(p, "exec"), "ask");
  assert.equal(perm.policyLevel(p, "external"), "ask");
});

check("decideFor：级别即动作（allow→allow / ask→ask / deny→deny）", () => {
  const p = { read: "allow", write: "deny", exec: "ask", external: "ask" };
  assert.equal(perm.decideFor(p, { tool: "read", target: "a" }).action, "allow");
  assert.equal(perm.decideFor(p, { tool: "write", target: "a" }).action, "deny");
  assert.equal(perm.decideFor(p, { tool: "bash", target: "a" }).action, "ask");
});

/* ══════════════ ③ 预设不变量 ══════════════ */

check("★ 没有任何预设自动放行 external", () => {
  for (const p of AUTONOMY_PRESETS) {
    assert.equal(p.policy.external, "ask", `预设 ${p.id} 的 external 必须是 ask`);
  }
});

check("三档预设都存在且 id 稳定", () => {
  assert.deepEqual(AUTONOMY_PRESETS.map((p) => p.id), ["cautious", "balanced", "autonomous"]);
});

check("presetById / presetOfPolicy 互相自洽", () => {
  for (const p of AUTONOMY_PRESETS) {
    assert.equal(perm.presetById(p.id)?.label, p.label);
    assert.equal(perm.presetOfPolicy(p.policy)?.id, p.id, `预设 ${p.id} 应能被反查`);
  }
  /* 微调过的策略不属于任何预设——不把改动硬说成某一档。
     注意用例选择：write→allow 恰好等于均衡档，必须选一个
     不对应任何预设的值（exec→deny）才能验"反查不到"。 */
  const tweaked = { ...DEFAULT_POLICY, exec: "deny" };
  assert.equal(perm.presetOfPolicy(tweaked), undefined);
});

/* ══════════════ ④ 摘要与标签 ══════════════ */

check("policySummary 说得出每一档的差别", () => {
  const s = perm.policySummary(AUTONOMY_PRESETS[0].policy);
  assert.ok(s.includes("读放行"));
  assert.ok(s.includes("会话外询问"));
  /* 自主档必须与谨慎档摘要不同，否则按钮上看不出切换生效 */
  assert.notEqual(perm.policySummary(AUTONOMY_PRESETS[0].policy), perm.policySummary(AUTONOMY_PRESETS[2].policy));
});

check("levelLabel / classLabel 措辞固定", () => {
  assert.equal(perm.levelLabel("allow"), "放行");
  assert.equal(perm.levelLabel("ask"), "询问");
  assert.equal(perm.levelLabel("deny"), "拒绝");
  assert.equal(perm.classLabel("external"), "会话外路径");
  assert.equal(perm.classLabel("unknown"), "未知工具");
});

/* ══════════════ ⑤ 持久化与消毒 ══════════════ */

check("savePolicy / loadPolicy round-trip", () => {
  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, v),
  };
  const p = { read: "allow", write: "deny", exec: "ask", external: "ask" };
  perm.savePolicy(store, "conv-a", p);
  assert.deepEqual(perm.loadPolicy(store, "conv-a"), p);
  /* 会话间不串味 */
  assert.deepEqual(perm.loadPolicy(store, "conv-b"), DEFAULT_POLICY);
});

check("★ 脏存储不静默生效：缺项/坏 JSON 整体回退默认", () => {
  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, v),
  };
  mem.set("cortex.policy.c1", "{坏JSON");
  assert.deepEqual(perm.loadPolicy(store, "c1"), DEFAULT_POLICY);
  mem.set("cortex.policy.c2", '{"read":"allow"}');
  assert.deepEqual(perm.loadPolicy(store, "c2"), DEFAULT_POLICY, "缺档的策略比没有更危险");
  mem.set("cortex.policy.c3", '{"read":"maybe","write":"ask","exec":"ask","external":"ask"}');
  assert.deepEqual(perm.loadPolicy(store, "c3"), DEFAULT_POLICY, "非法级别值不认");
});

check("★ 存储里被写成 external=allow 也不认（规则 2 的兜底）", () => {
  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, v),
  };
  mem.set("cortex.policy.c", '{"read":"allow","write":"allow","exec":"allow","external":"allow"}');
  const p = perm.loadPolicy(store, "c");
  assert.equal(p.external, "ask", "外部放行只能在审批卡上显式授权，存储层面不认");
});

/* ══════════════ ⑥ 源码级接线（策略层真的接进了 ChatPage） ══════════════ */

const chatSrc = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8");

check("自动作答 effect 存在（放行/拒绝类不等用户点卡）", () => {
  assert.ok(
    /for \(const a of rt\.approvals\) \{[\s\S]*?policyLevel\(policy, classifyRequest\(a\)\)[\s\S]*?rt\.decideApproval/.test(chatSrc),
    "应有遍历 rt.approvals 按策略自动 decideApproval 的 effect",
  );
});

check("★ 放行类映射成 always（不是逐次 allow）", () => {
  assert.ok(
    /level === "allow" \? "always" : "deny"/.test(chatSrc),
    "allow → always：逐次 allow 会让批量任务每步都走 IPC 往返",
  );
});

check("审批卡只渲染询问类（放行/拒绝类不过滤会闪一帧）", () => {
  assert.ok(
    /rt\.approvals\s*\n?\s*\.filter\(\(a\) => policyLevel\(policy, classifyRequest\(a\)\) === "ask"\)/.test(chatSrc),
    "渲染列表必须按策略过滤",
  );
});

check("策略按会话存取（切会话换策略，不串味）", () => {
  assert.ok(/savePolicy\(localStorage, draftConvRef\.current, policy\)/.test(chatSrc));
  assert.ok(/setPolicy\(loadPolicy\(localStorage, activeConvId\)\)/.test(chatSrc));
});

/* ── 汇总 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n策略门禁全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
