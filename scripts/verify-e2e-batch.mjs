/**
 * E2E 跑批机制门禁 —— 锁住"跑批不会骗人"。
 *
 * ## 为什么跑批本身也要门禁
 *
 * 跑批是"所有真实 UI 验证的总入口"。它的失败模式都不是报错，而是
 * **给出错误的绿色**：
 *
 *   · 退出码恒 0  → CI 永远绿，人也不看输出
 *   · 跳过当成通过 → 环境没就绪时静默算过
 *   · 失败不中断也不汇总 → 只看到第一个失败，后面回归被掩盖
 *   · `--only` 被 `--all` 覆盖 → 以为筛了一个，实际跑了十几分钟
 *
 * 这些都不会让跑批自己崩，所以必须用断言钉住。
 *
 * ## 测法
 *
 * 不跑真实 E2E（太慢），而是：
 *   1. 检查"失败是否真的变成非零退出码" —— 塞一个必然失败的假 E2E
 *   2. 检查"跳过是否计入失败" —— 直接调 Checks
 *   3. 检查参数优先级 —— 用 --list 看解析结果
 *
 * 假 E2E 用完即删，不留在仓库里。
 */
import { spawn } from "node:child_process";
import { writeFileSync, unlinkSync, existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const ROOT = path.resolve(".");
const FAKE = path.join(ROOT, "scripts", "zz-gate-probe-e2e.mjs");

/** 跑一条命令，返回 { code, out }。 */
function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
    child.on("error", () => resolve({ code: 1, out: "" }));
  });
}

/* ═══════════ ① 失败必须变成非零退出码 ═══════════ */

/**
 * 这是跑批最核心的契约。第一版我用 `... | tail` 看结果，退出码是 tail 的
 * （恒 0）—— 差点以为"失败也被正确报告了"。所以这里**不经管道**直接看
 * 子进程退出码，并且断言它非零。
 */
await test("失败的 E2E 会让跑批以非零退出码结束", async () => {
  writeFileSync(FAKE, 'console.log("❌ 这个假 E2E 必然失败");\nprocess.exit(1);\n');
  try {
    const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--only", "zz-gate-probe", "--no-build"]);
    assert.equal(r.code, 1, `失败项必须让跑批 exit 1，实际 ${r.code}`);
    assert.match(r.out, /失败项/, "汇总里要单列失败项，不能只说'有失败'");
    assert.match(r.out, /zz-gate-probe/, "要指出是哪一个失败");
  } finally {
    if (existsSync(FAKE)) unlinkSync(FAKE);
  }
});

await test("通过的 E2E 让跑批 exit 0", async () => {
  writeFileSync(FAKE, 'console.log("✅ 假 E2E 通过");\nprocess.exit(0);\n');
  try {
    const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--only", "zz-gate-probe", "--no-build"]);
    assert.equal(r.code, 0, `全通过应 exit 0，实际 ${r.code}\n${r.out.slice(-400)}`);
  } finally {
    if (existsSync(FAKE)) unlinkSync(FAKE);
  }
});

/* ═══════════ ② --only 必须优先于 --all ═══════════ */

/**
 * 实测踩到：`--all --only zz-fake` 跑了全部 13 个，十分钟才停。
 * `--only` 是显式收窄，语义上必须压过 `--all`，否则它没有任何
 * 组合可用（`--only` 单独用时又筛不到未登记的脚本）。
 */
await test("--only 压过 --all（不会被扩大成全部）", async () => {
  const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--only", "cost", "--list"]);
  assert.equal(r.code, 0);
  /* 只应列出名字含 cost 的，数量必须远小于全部。 */
  const listed = (r.out.match(/verify-[a-z-]*e2e/g) ?? []).length;
  assert.ok(listed <= 2, `--only cost 应只列 1 个，实际列了 ${listed} 个`);
  assert.match(r.out, /cost/, "应包含 cost 相关的那个");
  assert.ok(!/verify-security-e2e/.test(r.out), "不该把无关的也列进来");
});

/* ═══════════ ③ 跳过要计入失败 ═══════════ */

/**
 * 这条锁的是"环境没就绪时不许算通过"。本仓库反复踩假绿，
 * 根源就是"跳过 = 通过"。
 */
await test("Checks.skip 计入失败，且文案区分'未验证'", async () => {
  const { Checks } = await import(path.resolve("scripts/e2e-harness.mjs"));
  const c = new Checks("探针");
  /* 吞掉 skip 的打印，保持门禁输出干净。 */
  const oldLog = console.log;
  let printed = "";
  console.log = (...a) => { printed += a.join(" ") + "\n"; };
  try {
    c.skip("某环境检查", "runtime 未就绪");
  } finally {
    console.log = oldLog;
  }
  assert.equal(c.failed, 1, "跳过必须计为失败，否则假绿");
  assert.equal(c.skipped, 1);
  assert.equal(c.passed, false);
  assert.match(printed, /未验证/, "文案要让人看出是环境问题");
  assert.match(c.summary, /未验证/, "汇总里也要标出来");
});

await test("全部 ok 时 Checks 才判通过", async () => {
  const { Checks } = await import(path.resolve("scripts/e2e-harness.mjs"));
  const c = new Checks("探针");
  const oldLog = console.log;
  console.log = () => {};
  try {
    c.ok("A", true);
    c.ok("B", true);
  } finally {
    console.log = oldLog;
  }
  assert.equal(c.passed, true);
  assert.equal(c.failed, 0);
});

/* ═══════════ ④ harness 的关键防坑点不能被删 ═══════════ */

const harnessSrc = readFileSync(path.join(ROOT, "scripts", "e2e-harness.mjs"), "utf8");

await test("harness 必须删掉 ELECTRON_RUN_AS_NODE（否则窗口不创建）", () => {
  assert.match(harnessSrc, /delete\s+baseEnv\.ELECTRON_RUN_AS_NODE/,
    "少了这行 Electron 会退化成纯 Node，窗口根本不出现");
});

await test("harness 的就绪判据必须是 workspace（不是固定 sleep）", () => {
  assert.match(harnessSrc, /snapshot\?\.\(\)[\s\S]{0,120}workspace/,
    "应轮询真实状态，而不是 waitForTimeout 猜");
});

await test("harness 的 close 必须幂等（脚本自己关一次 + finally 再关）", () => {
  assert.match(harnessSrc, /if\s*\(closed\)\s*return/, "close 要能重复调用不报错");
});

/* ═══════════ ⑤ 跑批清单不能漏掉已存在的 E2E ═══════════ */

/**
 * 默认批次是手写的 7 个。风险是"新增 E2E 忘了登记" —— 那它永远不会
 * 在跑批里被执行，等于不存在。这里断言默认批次里的每个脚本都真实存在，
 * 反向漏登记则靠 `--all` 兜住（发现机制自动包含）。
 */
await test("harness 的就绪判据必须含 runtimeReady（workspace 不够）", () => {
  /**
   * ## 这条是本轮跑批抓到的真实缺陷
   *
   * 第一版 harness 用 `Boolean(snapshot.workspace)` 判就绪。单跑都过，
   * 但跑批时 `verify-agent-quota-e2e` 失败，报
   * "模型运行时未就绪（网关配置缺失），无法创建 worker"。
   *
   * 根因见 `pi-runtime.ts:1060` 的注释：`workspace` 是从
   * tenantId/conversationId **算出来**的，runtime 一构造就有值，
   * 但那时 `start()` 可能刚跑一半。真正的判据是 `isReady`
   * （session + modelRegistry + pinnedModel 三者齐备），
   * 现已通过 `snapshot.runtimeReady` 暴露。
   */
  assert.match(harnessSrc, /runtimeReady/,
    "harness 必须读 runtimeReady，否则会在模型未就绪时就开始断言");
  assert.ok(
    !/return Boolean\(s(?:nap)?\?\.workspace\);\s*$/.test(harnessSrc.replace(/\n/g, " ")),
    "不该只凭 workspace 判就绪",
  );
});

/**
 * 所有 E2E 脚本都不能只凭 workspace 判就绪。
 *
 * 这是**传播性缺陷**：45 个脚本各写一遍启动逻辑，修一个不影响其余。
 * 这里全量扫一遍，把同类问题一次钉住。
 */
await test("所有 *-e2e.mjs 不得只凭 workspace 判就绪", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    const src = readFileSync(path.join(dir, f), "utf8");
    /* 只看"return Boolean(...workspace)"且同一处没有 runtimeReady 的。 */
    for (const m of src.matchAll(/return\s+Boolean\([^)]*workspace[^)]*\)\s*;/g)) {
      const line = m[0];
      if (!/runtimeReady/.test(line)) offenders.push(`${f}: ${line.slice(0, 60)}`);
    }
  }
  assert.deepEqual(
    offenders, [],
    `这些脚本仍用 workspace 单判就绪，会偶发"网关配置缺失"：\n  ${offenders.join("\n  ")}`,
  );
});

await test("默认批次里的脚本都真实存在（防手写清单打错名字）", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  /**
   * 字符类必须含数字 —— 脚本名里有 `e2e`（是**数字 2**，不是字母）。
   *
   * 第一版写成 `[a-z-]+`，于是 `verify-agent-shape-e2e` 只能匹配到
   * `verify-agent-shape-e`（`2` 处截断），`existsSync` 找不到文件，
   * 报了"清单打错名字"的假红。教训：这条门禁测的是"名字对不对"，
   * 别让正则自己成为失败源 —— 用 `[^"]+` 全收，再由 existsSync 判定。
   */
  const names = [...src.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(names.length >= 5, `默认批次应有若干个，实际 ${names.length}`);
  for (const n of names) {
    assert.ok(
      existsSync(path.join(ROOT, "scripts", `${n}.mjs`)),
      `默认批次列了 ${n} 但脚本不存在 —— 跑批会直接失败`,
    );
  }
});

await test("跑批支持 --list（不跑就能看清单）", async () => {
  const r = await run("node", ["scripts/e2e-batch.mjs", "--list"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /将跑 \d+ 个 E2E/);
  assert.match(r.out, /预计总时长/, "要给出时长预期，用户才好决定跑不跑");
});

console.log("\n跑批机制门禁完成");
