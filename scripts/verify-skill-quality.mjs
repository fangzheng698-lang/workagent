/**
 * 技能质量门禁 —— 9 维静态评分（借鉴 darwin.skill 的 rubric）。
 *
 * ## 为什么不直接装 darwin.skill
 *
 * 评估过（2026-10-28）：darwin 的核心是「spawn 独立 judge 盲评 + git 棘轮」。
 * 在 Cortex 里这两条都落不了地：
 *
 *   1. Cortex 暴露给模型的 40 个工具里**没有派发子 agent 的能力**
 *      （实测：read/bash/powershell/edit/write/grep/find/ls/codemode/
 *      tool_search/fetch/web_search/task_list/capability_search/
 *      install_capability + playwright MCP）。`multiAgent` 是 UI 动作，
 *      不是模型可调的。darwin 会落到它自己的 dry_run 兜底分支，
 *      而它自己写「dry_run 比例 > 30% → 评估失效」。
 *   2. `~/.agents/skills`（Cortex 真实技能根，60+ 技能）**不是 git 仓库**，
 *      棘轮的 keep/revert 无 diff 可审。
 *
 * 所以只借 rubric，执行方式换成**纯静态分析**：不调模型、结果确定、
 * CI 可跑、零成本。代价是「实测表现」那一维（darwin 权重 23）测不了 ——
 * 本门禁**直接不计入**并按剩余维度归一化，绝不虚报。
 *
 * ## 判据设计原则：宁可漏判，不要错判
 *
 * 这个门禁的价值完全取决于报告可信。一条假缺陷会让人不再看报告。
 * 所以每处判定都做过真实语料校准（78 个技能跑过），并记下踩过的坑：
 *
 *   · `writing-skills` 的 "watch them fail" 是它的 TDD 术语（故意让测试
 *     失败），不是失败分支 → 失败信号只认「失败时/则/后」等有处置语义的词
 *   · `references/xxx.md` 是写作示范占位符，不是缺失文件 → 按文件名主干识别
 *   · `copywriting` 正文满是 `Avoid jargon` / `Don't ...`，只是没开专章
 *     → 正文禁止句式也算证据，但比专章少给分
 *
 * ## 分级与门槛
 *
 * 存量技能是外部生态产物，不可能为过门禁全部重写。门禁的作用是**防止
 * 新技能把平均水平拉低**，不是逼存量立刻达标：
 *
 *   · < 60  → 红，退出码 1（有硬缺陷：加载不了、路径错、几乎没内容）
 *   · 60-75 → 黄，只提示不拦（该改，但不阻塞）
 *   · ≥ 75  → 绿
 *
 * 用法：
 *   node scripts/verify-skill-quality.mjs            # 扫 ~/.agents/skills
 *   node scripts/verify-skill-quality.mjs --dir <p>  # 扫指定目录
 *   node scripts/verify-skill-quality.mjs --min 75   # 改红线下限
 *   node scripts/verify-skill-quality.mjs --top 20   # 只看最该改的 20 个
 *   node scripts/verify-skill-quality.mjs --json     # 机读输出
 */
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

/* ── 参数 ── */
const argv = process.argv.slice(2);
const argOf = (flag, dflt) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const hasFlag = (f) => argv.includes(f);
const ROOT = argOf("--dir", path.join(os.homedir(), ".agents", "skills"));
const MIN = Number(argOf("--min", "60"));
const TOP = Number(argOf("--top", "0"));
const JSON_OUT = hasFlag("--json");

/* ── 把 TS 打分器打包成可 import 的模块（仓库统一做法，见 AGENTS.md §4） ── */
const tmpMod = `/tmp/verify-skill-quality-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/skill-score.ts"],
  bundle: true, format: "esm", outfile: tmpMod, logLevel: "silent",
});
const sc = await import(`file://${tmpMod}?t=${Date.now()}`);
fs.rmSync(tmpMod, { force: true });

let fails = 0;
const check = (label, ok, extra = "") => {
  if (JSON_OUT) return;
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ════════════ ① 打分器自身的单元测试 ════════════
 *
 * 门禁必须自证：一个"永远返回 80 分"的打分器也能让真语料全绿。
 * 所以先用手工构造的样本钉住每根刻度，再拿去跑真实技能。
 *
 * ## 为什么用裸 test() 而不是 `node --test`
 *
 * `node:test` 的 `test()` 是**登记**，由事件循环在末尾调度执行。这里直接
 * `node scripts/...` 跑（不是 `--test` 模式），登记后靠进程自然结束触发。
 * 所以**绝不能在这之后立刻 process.exit** —— 那会让所有断言一行都不执行，
 * 而脚本照样打印"全部通过"。
 *
 * 这个坑第一版踩过：`node --test scripts/verify-skill-quality.mjs` 看似
 * 在跑测试，实际是 `--test` 把整个脚本当测试文件加载、`process.exit`
 * 抢先结束，TAP 输出 0 行。现在的写法与 `verify-agent-boundary.mjs`
 * 一致（那个脚本 11 个断言是真跑过的），并在末尾用 `await` 等测试收敛。
 */
let unitFails = 0;
/** 已执行的自检条数。写死数字会与事实脱节（加断言忘了改 → 报告里永远是旧数）。 */
let unitRan = 0;
const t = (name, fn) => {
  unitRan += 1;
  try {
    fn();
  } catch (e) {
    unitFails += 1;
    console.error(`❌ 打分器自检失败：${name}\n   ${e.message}`);
  }
};

t("好技能应高分", () => {
  const good = `---
name: demo-good
description: Use when the user needs to convert a CSV to JSON. Triggers on "转成 json".
---

# Demo

## Workflow
1. 运行 \`node convert.mjs --in a.csv\` 产出 out.json
2. 校验 \`jq . out.json\` 输出

如果命令失败，先检查是否装了 jq，否则用 node 内置 JSON 兜底并重试。

🔴 CHECKPOINT：覆盖已有 out.json 前必须先问用户。

## 不要做什么
- 不要覆盖用户已有的文件
- 不要假设 CSV 有表头
`;
  const r = sc.scoreSkill(good, "/tmp/demo-good/SKILL.md", () => true);
  assert.ok(r.total >= 85, `好技能应 ≥85，实得 ${r.total}`);
  assert.equal(sc.gradeOf(r.total), "pass");
});

t("坏技能应低分", () => {
  /**
   * 这个样本刻意同时踩多个维度，让"坏"是可归因的：
   *   · name 非 kebab-case      → frontmatter 扣分
   *   · description 带空话       → frontmatter 扣分（「根据情况灵活把握」）
   *   · 无标题、无步骤           → workflow / structure 扣分
   *   · 软化措辞 4 处            → specificity 扣分
   *   · 无失败分支、无反例       → failure / blacklist 扣分
   */
  const bad = `---
name: Bad_Skill
description: 处理文件，根据情况灵活把握。
---
这个技能可以帮你处理各种文件，建议根据情况灵活把握，视情况而定。
`;
  const r = sc.scoreSkill(bad, "/tmp/bad/SKILL.md", () => true);
  assert.ok(r.total < 60, `坏技能应 <60，实得 ${r.total}`);
  assert.equal(sc.gradeOf(r.total), "fail");
  /* 逐项验证扣分理由真的指向缺陷，而不是靠总分凑出来 */
  const byId = Object.fromEntries(r.dims.map((d) => [d.id, d]));
  assert.ok(byId.frontmatter.score <= 6, `frontmatter 应扣分，实得 ${byId.frontmatter.score}`);
  assert.ok(
    byId.frontmatter.reasons.some((x) => x.includes("空话")),
    `空话描述应被点出：${byId.frontmatter.reasons.join("；")}`,
  );
  assert.ok(byId.specificity.score < 6, "软化措辞应扣分");
  assert.ok(byId.structure.score < 8, "无标题应扣分");
  assert.ok(byId.blacklist.score < 6, "无反例应扣分");
  assert.ok(byId.failure.score <= 3, "无失败分支应扣分");
});

t("无 frontmatter 直接判 0（加载不到）", () => {
  const r = sc.scoreSkill("# 只有正文\n没有 frontmatter", "/tmp/x/SKILL.md", () => true);
  const fm = r.dims.find((d) => d.id === "frontmatter");
  assert.equal(fm.score, 0);
  assert.ok(fm.reasons.some((x) => x.includes("frontmatter")));
});

t("占位符引用不算缺失（第一版误判过）", () => {
  const withPlaceholder = `---
name: demo-ph
description: Use when referencing files.
---
见 references/xxx.md 的形状。见 scripts/<name>.mjs 的形状。
`;
  const r = sc.scoreSkill(withPlaceholder, "/tmp/ph/SKILL.md", () => false);
  const res = r.dims.find((d) => d.id === "resources");
  assert.equal(res.score, 10, `占位符被当成缺失：${res.reasons.join("；")}`);
});

t("真实缺失的引用要扣分", () => {
  const broken = `---
name: demo-broken
description: Use when referencing files.
---
先读 references/real-guide.md 再动手。
`;
  const r = sc.scoreSkill(broken, "/tmp/bk/SKILL.md", () => false);
  const res = r.dims.find((d) => d.id === "resources");
  assert.ok(res.score < 10, "不存在的随包引用应扣分");
  assert.ok(res.reasons.join().includes("real-guide.md"));
});

t("方法论里的 fail 不算失败分支（第一版误判过）", () => {
  /* writing-skills 的真实形态：fail 指"让测试失败"，是方法论术语 */
  const tdd = `---
name: demo-tdd
description: Use when writing tests.
---
# TDD
## Workflow
1. Write test
2. Watch it fail
3. Make it pass
避免 error messages 里塞堆栈。
`;
  const r = sc.scoreSkill(tdd, "/tmp/tdd/SKILL.md", () => true);
  const f = r.dims.find((d) => d.id === "failure");
  assert.ok(f.reasons.some((x) => x.includes("失败分支")), `不应把方法论术语当失败分支：${f.reasons.join("；")}`);
});

t("正文禁止句式部分算账（无专章但不扣满）", () => {
  const inlineBans = `---
name: demo-bans
description: Use when writing copy.
---
# Copy
Avoid jargon. Don't say everything everywhere. Never use filler words.
`;
  const r = sc.scoreSkill(inlineBans, "/tmp/bn/SKILL.md", () => true);
  const b = r.dims.find((d) => d.id === "blacklist");
  /* 有禁止句式但无专章：扣 2，不是扣 6 */
  assert.equal(b.score, 8, `期望 8，实得 ${b.score}：${b.reasons.join("；")}`);
});

/**
 * 这两条是为了防止我把「失败模式编码」的判据放宽成乱认。
 *
 * 背景：为了认出真实技能主流的「症状|原因|处置」表格，判据从"单句"扩到
 * "单句 or 表格行 or 失败专章"。放宽后必须钉住下限 —— 一份**通篇只有
 * happy path、只字不提失败**的技能，失败维度必须拿不到显式分支那 3 分。
 *
 * ## 为什么阈值写"断言 reasons 里有缺分支"而不是"分数 <= N"
 *
 * 第一版写成 `score <= 3`，结果把 `hasBranch` 恒置 true 的变异**放过去了**：
 * 在那个变异下样本仍得 3 分（另两项扣分还在），恰好卡在阈值上。
 * 分数是多个扣分项叠加的结果，用总分当判据会被别的项掩盖。
 * 所以直接断言**扣分理由里有没有「缺显式分支」那一条** —— 这才是这个
 * 判据真正负责的东西。
 */
t("纯 happy path 的技能不得被误判为有失败分支", () => {
  const happyOnly = `---
name: demo-happy
description: Use when posting a message.
---
# Post

## Workflow
1. Run \`post.mjs hello\`
2. Check the output

| Step | Output |
|---|---|
| 1 | Message sent |
| 2 | Output shown |
`;
  const r = sc.scoreSkill(happyOnly, "/tmp/hp/SKILL.md", () => true);
  const f = r.dims.find((d) => d.id === "failure");
  assert.ok(
    f.reasons.some((x) => x.includes("显式分支")),
    `纯正向流程应被判缺显式分支，实得 ${f.score}：${f.reasons.join("；") || "(无扣分理由)"}`,
  );

  /* 更毒的一种：只有「表」但毫无失败语义，也不该被表格判据混过去 */
  const tableNoFail = `---
name: demo-tf
description: Use when listing options.
---
# Options
| Name | Purpose |
|---|---|
| a | does a |
| b | does b |
| c | does c |
`;
  const r2 = sc.scoreSkill(tableNoFail, "/tmp/tf/SKILL.md", () => true);
  const f2 = r2.dims.find((d) => d.id === "failure");
  assert.ok(
    f2.reasons.some((x) => x.includes("显式分支")),
    `无失败语义的表格应被判缺显式分支，实得 ${f2.score}：${f2.reasons.join("；") || "(无扣分理由)"}`,
  );

  /**
   * 最毒的一种：**三列表格、但有 id 无处置动作**。
   *
   * 这条是变异测试逼出来的：把 `isTableRow` 里的 `ACTION.test(line)` 去掉后，
   * 上面那条两列表断言照样通过 —— 因为它连"两列"都不满足更严的条件。
   * 真正会漏网的是这种「看起来像 症状|原因|处置 但其实只是常规三列说明表」。
   * 没有处置动词就不该算失败编码。
   */
  const threeColNoAction = `---
name: demo-3col
description: Use when describing steps.
---
# Steps
| Step | Owner | Notes |
|---|---|---|
| 1 | Alice | first stage |
| 2 | Bob | second stage |
| 3 | Carol | third stage |
`;
  const r3 = sc.scoreSkill(threeColNoAction, "/tmp/3c/SKILL.md", () => true);
  const f3 = r3.dims.find((d) => d.id === "failure");
  assert.ok(
    f3.reasons.some((x) => x.includes("显式分支")),
    `无处置动作的三列表不该算失败编码，实得 ${f3.score}：${f3.reasons.join("；") || "(无扣分理由)"}`,
  );
});

t("表格形式写失败处置应被认可（真实技能的主流写法）", () => {
  const tableForm = `---
name: demo-tbl
description: Use when running the CLI.
---
# Run

## 失败时怎么办
| 症状 | 原因 | 处置 |
|---|---|---|
| \`cli: command not found\` | 未安装 | 停手，告知用户先安装 |
| 超时 | 网络慢 | 重试一次，仍失败则告知 |
| 输出越界 | 范围写错 | 重新取行列数后再写 |
`;
  const r = sc.scoreSkill(tableForm, "/tmp/tbl/SKILL.md", () => true);
  const f = r.dims.find((d) => d.id === "failure");
  assert.ok(
    !f.reasons.some((x) => x.includes("显式分支")),
    `表格形态的失败表不该被判缺分支：${f.reasons.join("；") || "(无扣分理由)"}`,
  );
  assert.ok(f.score >= 9, `表格形态的失败表应被认可，实得 ${f.score}：${f.reasons.join("；")}`);
});

t("评分门槛分级", () => {
  assert.equal(sc.gradeOf(59.9), "fail");
  assert.equal(sc.gradeOf(60), "warn");
  assert.equal(sc.gradeOf(75), "pass");
});

t("权重合计 = 100 且每个维度都被打分", () => {
  const sum = sc.RUBRIC.reduce((a, r) => a + r.weight, 0);
  assert.equal(sum, 100, `权重合计 ${sum} ≠ 100`);
  const sample = sc.scoreSkill("---\nname: a\ndescription: b\n---\n正文", "/tmp/a/SKILL.md", () => true);
  assert.equal(sample.dims.length, sc.RUBRIC.length);
  for (const d of sample.dims) {
    assert.ok(d.weight > 0, `${d.label} 权重为 0`);
    assert.ok(Math.abs(d.gap - (d.weight * (10 - d.score)) / 10) < 1e-6, `${d.label} gap 算错`);
  }
});

/* ════════════ ③ 真实语料评分 ════════════ */
const files = [];
if (fs.existsSync(ROOT)) {
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === "SKILL.md") files.push(p);
    }
  };
  walk(ROOT, 0);
}

if (files.length === 0) {
  /**
   * 扫不到技能 = 未验证，不能算通过。
   *
   * 本仓库反复出现的"假绿"：脚本找不到输入就 exit 0，跑批把"一项都没验"
   * 记成 PASS。这里用 exit 2 与断言失败的 1 区分。
   */
  console.log(`⚠️ ${ROOT} 下没找到任何 SKILL.md —— 未验证（不是通过）`);
  process.exit(2);
}

const reports = files
  .map((f) => {
    const raw = fs.readFileSync(f, "utf8");
    return sc.scoreSkill(raw, f, (p) => fs.existsSync(p));
  })
  .sort((a, b) => a.total - b.total);

const failedList = reports.filter((r) => r.total < MIN);
const warnList = reports.filter((r) => r.total >= MIN && r.total < 75);
const avg = reports.reduce((a, r) => a + r.total, 0) / reports.length;

if (JSON_OUT) {
  console.log(JSON.stringify({
    root: ROOT,
    count: reports.length,
    avg: Math.round(avg * 10) / 10,
    min: MIN,
    failed: failedList.map((r) => ({ name: r.name, total: r.total, file: r.file, reasons: r.dims.flatMap((d) => d.reasons) })),
    reports,
  }, null, 2));
} else {
  console.log(`\n扫描：${ROOT}`);
  console.log(`技能数：${reports.length}　均分：${avg.toFixed(1)}　红线：${MIN}\n`);

  /* ── 最该先改的（按分数升序，同时给出加权短板最大的维度） ── */
  const showN = TOP > 0 ? TOP : reports.length;
  console.log("─".repeat(88));
  console.log("分数   技能                                加权短板最大的维度（先改这个涨分最多）");
  console.log("─".repeat(88));
  for (const r of reports.slice(0, showN)) {
    const mark = r.total < MIN ? "❌" : r.total < 75 ? "⚠️ " : "  ";
    console.log(`${mark} ${r.line}`);
  }
  if (TOP > 0 && reports.length > TOP) {
    console.log(`… 其余 ${reports.length - TOP} 个略（--top 0 看全部）`);
  }

  /* ── 分布 ── */
  const buckets = { "红 <60": 0, "黄 60-75": 0, "绿 75-85": 0, "优 ≥85": 0 };
  for (const r of reports) {
    if (r.total < 60) buckets["红 <60"]++;
    else if (r.total < 75) buckets["黄 60-75"]++;
    else if (r.total < 85) buckets["绿 75-85"]++;
    else buckets["优 ≥85"]++;
  }
  console.log("\n分布：" + Object.entries(buckets).map(([k, v]) => `${k}=${v}`).join("  "));

  /* ── 各维度均分：一眼看出这批技能的共性短板 ── */
  const dimAvg = new Map();
  for (const r of reports) {
    for (const d of r.dims) {
      const cur = dimAvg.get(d.label) ?? { sum: 0, n: 0 };
      cur.sum += d.score; cur.n += 1;
      dimAvg.set(d.label, cur);
    }
  }
  console.log("\n各维度均分（系统性短板在这里看）：");
  for (const [label, v] of dimAvg) {
    const m = v.sum / v.n;
    const bar = "█".repeat(Math.round(m)) + "░".repeat(10 - Math.round(m));
    console.log(`  ${label.padEnd(16)} ${bar} ${m.toFixed(1)}`);
  }

  /* ── 失败明细 ── */
  if (failedList.length) {
    console.log(`\n${failedList.length} 个技能低于红线 ${MIN}，逐条理由：`);
    for (const r of failedList) {
      console.log(`\n  ❌ ${r.name}（${r.total}）${r.file}`);
      for (const d of r.dims) {
        if (d.reasons.length) console.log(`     · ${d.label}：${d.reasons.join("；")}`);
      }
    }
  }

  console.log("");
  check(`打分器自检`, unitFails === 0, unitFails ? `${unitFails}/${unitRan} 项失败` : `${unitRan} 项断言通过`);
  check(`没有技能低于红线 ${MIN}`, failedList.length === 0,
    failedList.length ? `${failedList.length} 个：${failedList.map((r) => r.name).slice(0, 5).join("、")}` : "");

  if (warnList.length) {
    console.log(`\n提示：${warnList.length} 个技能在 60-75 区间（不拦，但值得改）。`);
  }
}

/**
 * 结论。
 *
 * 退出码语义（三者必须可分，否则 CI 分不清"通过"和"没验"）：
 *   0 = 全部达标
 *   1 = 有技能低于红线（或打分器自检失败）
 *   2 = 未验证（扫不到任何 SKILL.md）
 *
 * 这里是 `process.exit(...)` 而不是 `# tests/pass/fail` 统计：
 * 上层跑批看的是退出码。但**自检失败必须让它变成 1** —— 一个坏掉的
 * 打分器说"全部通过"比直接报错更危险。
 */
const bad = failedList.length + unitFails;
process.exit(bad > 0 ? 1 : 0);
