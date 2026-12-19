/**
 * 变异验证：确认范围闸门禁不是空断言（第 1 步骨架）。
 *
 * ## 做法
 *
 * 基线 = 真实 scope-gate.ts 打包后跑关键用例（应全绿）。
 * 变异 = 在**临时副本**上把某条规则短路掉（复现"实现漏判"），重新打包，
 *        确认对应的那条断言从绿变红。抓不到 = 门禁是假门禁。
 *
 * 变异点（第 2 步实现后逐个生效）：
 *   M1 去掉 exclusions 判断 → T4 应失败（"排除目标"变成放行）
 *   M2 去掉 forbidden 判断  → T6 应失败（禁止动作变成放行）
 *   M3 把超预算判断改成 pass → T7 应失败
 *
 * ## 阶段：第 1 步（骨架）
 *
 * decideScope 还是恒 pass 的 stub，基线不绿，此时做变异无意义。
 * 检测到 SCOPE_GATE_STUB === true 时诚实 SKIP（明确告知，不假绿），
 * 第 2 步实现落地后本脚本自动进入真实变异验证。
 */
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-mut-"));
const SRC = "electron/core/scope-gate.ts";

async function load(entry) {
  const out = path.join(tmpDir, `m-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    outfile: out,
    logLevel: "silent",
    platform: "node",
  });
  const m = await import(`file://${out}?t=${Date.now()}`);
  return m;
}

try {
  const base = await load(SRC);
  if (base.SCOPE_GATE_STUB === true) {
    console.log("⏭  变异验证 SKIP：scope-gate 仍是契约桩（基线未绿），第 2 步实现后自动生效");
    process.exit(0);
  }

  /* ── 基线：真实实现应全绿 ── */
  const scope = {
    id: "lab", name: "lab",
    authorization: { ref: "SOW-X", issuer: "X", validFrom: "2026-01-01", validUntil: "2026-12-31" },
    targets: ["10.2.38.0/24"],
    exclusions: ["10.2.38.1"],
    methods: ["recon", "scan"],
    forbidden: ["waf-evasion", "dos"],
    budgets: { maxHosts: 2, maxRequests: 100 },
  };
  const call = (command) => ({ tool: "bash", input: { command }, trust: "partial" });
  const ctx = (over = {}) => ({ turnCount: 1, usedHosts: new Set(), usedRequests: 0, ...over });

  const baseline = {
    t4: base.decideScope(call("nmap 10.2.38.1"), scope, ctx()).action,
    t6: base.decideScope(call("wfuzz --bypass-waf http://10.2.38.10"), scope, ctx()).action,
    t7: base.decideScope(call("nmap 10.2.38.10"), scope, ctx({ usedRequests: 101 })).action,
  };
  let ok = true;
  for (const [k, action] of Object.entries(baseline)) {
    const pass = action === "deny";
    console.log(`${pass ? "✅" : "❌"} 基线 ${k}: ${action}`);
    ok &&= pass;
  }

  /* ── 变异：源码级短路，确认断言能抓到 ──
   * 逐行找第一个「以 if ( 开头且含关键字」的行，整行短路成 if (false)。
   * 不用跨行正则：if 条件里有嵌套括号（targets.some(...)），[^)]* 会失配。
   * 前置校验：实现必须把每个规则判断写成单行 if，否则这里会漏变异。 */
  const srcText = fs.readFileSync(SRC, "utf8");
  const mutations = [
    { name: "M1 去 exclusions", keyword: "scope.exclusions", hits: "t4" },
    { name: "M2 去 forbidden", keyword: "scope.forbidden", hits: "t6" },
    { name: "M3 去 budget",    keyword: "scope.budgets",   hits: "t7" },
  ];

  function shortCircuit(src, keyword) {
    let hit = false;
    const lines = src.split("\n").map((line) => {
      if (!hit && line.trimStart().startsWith("if (") && line.includes(keyword)) {
        hit = true;
        return line.replace(/^\s*if \(.*$/, "  if (false) {");
      }
      return line;
    });
    return { text: lines.join("\n"), hit };
  }

  for (const mut of mutations) {
    const { text: mutatedText, hit } = shortCircuit(srcText, mut.keyword);
    if (!hit) {
      console.log(`⚠️  ${mut.name}: 未匹配到变异点（实现写法可能不同，需更新 keyword）`);
      ok = false;
      continue;
    }
    const mutFile = path.join(tmpDir, `${mut.name.replace(/\W/g, "")}.ts`);
    fs.writeFileSync(mutFile, mutatedText, "utf8");
    const m = await load(mutFile);
    const action = m.decideScope(
      call(mut.hits === "t4" ? "nmap 10.2.38.1" : mut.hits === "t6" ? "wfuzz --bypass-waf http://10.2.38.10" : "nmap 10.2.38.10"),
      scope,
      ctx(mut.hits === "t7" ? { usedRequests: 101 } : {}),
    ).action;
    const caught = action === "pass"; // 变异后应放行 = 门禁能抓到漏判
    console.log(`${caught ? "✅" : "❌"} ${mut.name}: 变异后 ${action}（期望 pass = 门禁抓到了）`);
    ok &&= caught;
  }

  console.log(ok ? "\n变异验证通过：门禁能抓到漏判" : "\n变异验证失败：门禁可能是空断言");
  process.exit(ok ? 0 : 1);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
