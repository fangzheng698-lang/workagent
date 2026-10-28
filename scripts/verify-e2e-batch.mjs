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
import * as os from "node:os";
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
    /**
     * 必须带 `--no-probe`：预检会真起一个 Electron 窗口做一次模型调用，
     * 既慢（十几秒）又可能因环境波动干扰这条断言。门禁验的是**汇总逻辑**，
     * 与环境无关。
     */
    const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--only", "zz-gate-probe", "--no-build", "--no-probe"]);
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
    const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--only", "zz-gate-probe", "--no-build", "--no-probe"]);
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

/**
 * ## 反向检查：存在的 E2E 必须登记进默认批次
 *
 * 上面那条只验"批次里写的脚本存在"（正向）。但真正的风险是反过来的：
 * **新写了一个 E2E，忘了往批次里加** —— 它永远不在跑批里执行，等于不存在。
 *
 * 这不是假想：我写完 `verify-min-visible-e2e.mjs` 之后就漏登记了，
 * 直到做收尾盘点才发现。而上一轮我刚因为"清单式门禁只护住想到的那些"
 * 把 scan 范围从 `*-e2e.mjs` 扩到全目录 —— 同一个问题换个形态又犯了一次。
 *
 * 排除清单（`EXEMPT`）要求给出**理由**，不是简单列名字：
 * 一张没有理由的白名单，三个月后没人敢删。
 */
await test("存在的 E2E 必须登记进默认批次（防新脚本静默不跑）", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  const registered = new Set([...src.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]));

  /**
   * 明确不纳入默认批次的，必须写清为什么。
   *
   * 共同点：依赖**外部条件**（真实网关凭证、seatbelt 沙箱、打包产物、
   * 特定网络出口）。在普通开发机上跑会红得莫名其妙 —— 那不叫严格，
   * 叫噪声，而且会训练人忽略失败。
   */
  const EXEMPT = new Map([
    ["electron-e2e", "基础冒烟：跑批里每个 e2e 都已隐含覆盖它启动窗口的部分"],
    ["verify-egress-e2e", "依赖真实外网出口，沙箱内必红"],
    ["verify-sandbox-e2e", "依赖 seatbelt 沙箱能力，非 mac 环境不可用"],
    ["verify-security-e2e", "依赖打包产物与系统权限，属发布前验证"],
    ["verify-project-e2e", "依赖真实项目目录，机器间不一致"],
    ["verify-command-semantics-e2e", "命令语义闸，改动频率低且已有纯函数覆盖"],
    ["verify-multi-agent-e2e", "已被 verify-mode-block-e2e 的真实 UI 路径覆盖"],
    ["install-e2e", "不启 Electron，靠 npx 拉真实 MCP 包：需要外网且慢，属独立冒烟"],
  ]);

  const all = readdirSync(path.join(ROOT, "scripts"))
    .filter((f) => f.endsWith("-e2e.mjs"))
    .map((f) => f.replace(/\.mjs$/, ""));

  const forgotten = all.filter((n) => !registered.has(n) && !EXEMPT.has(n));

  assert.deepEqual(
    forgotten, [],
    `这些 E2E 没登记进跑批，永远不会被执行：\n  ${forgotten.join("\n  ")}\n` +
    `要么加进 DEFAULT_BATCH，要么在 EXEMPT 里写清理由。`,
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

await test("漏登记在新清单里也能发现（反向：--all 自动包含）", async () => {
  const r = await run("node", ["scripts/e2e-batch.mjs", "--all", "--list"]);
  assert.equal(r.code, 0);
  /* --all 靠目录扫描，数量必须 >= 默认批次 */
  const listed = (r.out.match(/verify-[a-z0-9-]+/g) ?? []).length;
  assert.ok(listed >= 7, `--all 应至少列出默认批次那么多，实际 ${listed}`);
});

/* ═══════════ ⑥ 跳过不许算通过（跑批假绿的真正来源） ═══════════ */

/**
 * ## 这条是本轮实际抓到的假绿
 *
 * 跑批第 6 项 `verify-mode-block-e2e` 打印
 * "⏭️ runtime 未就绪 —— 跳过（不假红）" 然后 **process.exit(0)**，
 * 跑批把它当 **✅ PASS** 汇总。于是"窗口没起来"和"全部断言通过"
 * 在结果里长得一模一样 —— 这正是本仓库反复出现的假绿，
 * 而我上一轮只修了 harness，没修这些老脚本。
 *
 * 现在未就绪一律 exit 2，跑批单独统计为"未验证"，且仍算不通过。
 */
await test("E2E 未就绪时不得 exit 0（否则被当成 PASS）", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    /* 去注释：修好之后我在旁边写了说明文字，其中含"未就绪"与"exit(0)"。 */
    const src = readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ");
    if (/未就绪[\s\S]{0,200}?process\.exit\(0\)/.test(src)) offenders.push(f);
  }
  assert.deepEqual(
    offenders, [],
    `这些脚本把"未就绪"当通过（exit 0），会让跑批假绿：\n  ${offenders.join("\n  ")}`,
  );
});

await test("未就绪应统一 exit 2（与断言失败区分）", () => {
  const dir = path.join(ROOT, "scripts");
  let withExit2 = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    /**
     * finish(2) 与 process.exit(2) 等价：早退路径收进 finish 后，
     * 源码里不再直接写 exit(2)，但不能因此被判成"没区分未验证"。
     */
    const src = readFileSync(path.join(dir, f), "utf8");
    if (/未就绪[\s\S]{0,240}?(?:process\.exit\(2\)|finish\(2\))/.test(src)) {
      withExit2 += 1;
    }
  }
  assert.ok(withExit2 >= 5, `应有多个脚本用 exit 2 表示未验证，实际 ${withExit2}`);
});

/* ═══════════ ⑦ 页面加载不能成为硬门槛 ═══════════ */

/**
 * 跑批第 7 项 `verify-agent-boundary-e2e` 挂在
 * `page.waitForLoadState: Timeout 30000ms exceeded` —— 默认 30 秒，
 * 而跑批时前面刚退出一堆 Electron，系统负载高，30 秒不够。
 *
 * 更根本的判断：加载态只是最早的提示，真正的就绪信号是后面的
 * runtimeReady 轮询。把加载态当硬门槛，会让"机器慢"变成"测试失败"。
 */
await test("waitForLoadState 不得用默认 30s 超时（跑批负载下会误杀）", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    /**
     * 先去掉注释再扫。
     *
     * egress/sandbox/security 三个脚本的注释里写着
     * `再 waitForLoadState("domcontentloaded") 会白等到超时（实测 30s）`
     * —— 它们是**知道这个坑才刻意不调**的。不去注释就会把这段
     * 说明文字当成违规代码，报假红。
     */
    const src = readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ");
    for (const m of src.matchAll(/\b(?:page|win)\.waitForLoadState\([^)]*\)/g)) {
      if (!/timeout/.test(m[0])) offenders.push(`${f}: ${m[0]}`);
    }
  }
  assert.deepEqual(offenders, [], `这些地方会因机器慢而误报失败：\n  ${offenders.join("\n  ")}`);
});

/* ═══════════ ⑧ 批量替换引入的静默 bug ═══════════ */

/**
 * ## 这条来自我自己造成的真实 bug
 *
 * 上一轮我用脚本批量把
 *   `return Boolean(s?.workspace)`
 * 替换成含 `runtimeReady` 的版本，但替换模板里写的是 **`snap`**，
 * 而 `verify-mode-block-e2e.mjs` 里声明的变量叫 **`s`**。
 *
 * 后果极其隐蔽：
 *   · `snap` 未定义 → 在 page.evaluate 里抛 ReferenceError
 *   · 外层 `.catch(() => false)` 把它吞掉
 *   · 于是 ready **永远为 false**，脚本永远走"未就绪"分支
 *
 * 表现是"这个 E2E 一直未验证"，看起来像环境问题，其实是代码 bug。
 * 而且它**通过了所有语法检查**（未定义变量在运行期才报）。
 *
 * 所以这里静态比对：同一个 evaluate 里声明的快照变量名，必须与
 * 后面用的名字一致。
 */
await test("就绪判据里的变量名必须与声明一致（防批量替换踩坑）", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    const src = readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ");
    const re = /const\s+(\w+)\s*=\s*await\s+window\.cerebro\?\.snapshot[\s\S]{0,300}?return\s+Boolean\((\w+)\?\.workspace\)/g;
    for (const m of src.matchAll(re)) {
      if (m[1] !== m[2]) offenders.push(`${f}: 声明 ${m[1]} 却用 ${m[2]}`);
    }
  }
  assert.deepEqual(
    offenders, [],
    `变量名不一致会让就绪判据恒为 false（且被 .catch 吞掉）：\n  ${offenders.join("\n  ")}`,
  );
});

/**
 * ## 这条来自另一个真实教训
 *
 * 走 UI 发送的 E2E，如果只 `keyboard.press("Enter")` 而不校验结果，
 * 会在"消息根本没发出去"的状态下继续断言，最后报出"产物为空"
 * 这种误导性结论（实际浪费 7 分钟）。
 *
 * 所以要求：凡是走 UI 发送的，必须调用 harness 的 `sendMessage`
 * （它内含 focus + 清空校验），或自己显式断言输入框已清空。
 */
await test("走 UI 发送的 E2E 必须校验'真的发出去了'", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs")) continue;
    const src = readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ");
    /* 有 Enter 发送动作，却没有 sendMessage，也没有清空校验。 */
    const usesEnter = /keyboard\.press\(\s*["']Enter["']\s*\)/.test(src);
    const usesHarness = /sendMessage\s*\(/.test(src);
    const checksCleared = /textarea[^;]{0,80}value[\s\S]{0,60}===\s*["']["']/.test(src);
    if (usesEnter && !usesHarness && !checksCleared) offenders.push(f);
  }
  assert.deepEqual(
    offenders, [],
    `这些脚本按了回车但不确认发出去，失败时会给出误导性结论：\n  ${offenders.join("\n  ")}`,
  );
});

/* ═══════════ ⑨ 跑批不能留下自己的垃圾 ═══════════ */

/**
 * ## 这条来自本轮最贵的一次误判
 *
 * 跑批第二次跑出 5/7，其中 cost 花了 **810 秒**才失败 —— 而单独重跑
 * 只要 49 秒且一次通过。我一度当成代码回归去查断言。
 *
 * 真实原因是累积垃圾：每个 E2E 实例在 $TMPDIR 留下
 * `cortex-<runId>-ud`（Electron userData）与 `-ws`（工作区），
 * 从不清理，实测累积 **440 个 userData 共 1.2GB**。串行跑到后段，
 * IO 与系统状态变差，于是"越跑越慢、最后失败"。
 *
 * 这类问题比"漏跑"更阴险：跑批给出的数字看起来是可信的，
 * 只是随着时间悄悄变差，最后把环境问题伪装成代码回归。
 *
 * 现在：harness 的 close 清自己那份；跑批层再按"本次新增"兜底清一遍
 * （覆盖 12 个仍自建 launch 的脚本）。
 */
await test("harness 必须在 close 时清理自己的临时目录", () => {
  assert.match(harnessSrc, /rmSync\(udDir/, "必须清 userData（1.2GB 的元凶）");
  assert.match(harnessSrc, /rmSync\(wsDir/, "必须清工作区");
});

await test("清理必须延后到知道成败之后（否则删掉失败现场）", () => {
  assert.match(harnessSrc, /_activeCleanupRegistry/, "清理要通过注册表延后执行");
  assert.match(harnessSrc, /失败现场已保留/, "失败时要保留现场并提示位置");
});

await test("自建 launch 必须调用 cleanupOwnedDirs（跑批兜底盖不住早退和旧命名）", () => {
  /**
   * 跑批层的 snapshot 只能在脚本正常返回后扫一遍。两条路会漏：
   *   · 脚本中途 process.exit，且没人在 exit 前删
   *   · 命名不是 cortex-*-ud/ws（electron-e2e 用 cerebro-e2e-*）
   * 所以每个自建 electron.launch 的脚本，源码里必须自己调清理。
   */
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith("-e2e.mjs") && f !== "electron-e2e.mjs") continue;
    const src = readFileSync(path.join(dir, f), "utf8");
    if (!/electron\.launch\(/.test(src)) continue;
    if (!/cleanupOwnedDirs\(/.test(src) && !/from\s+"\.\/e2e-harness\.mjs"/.test(src)) {
      offenders.push(f);
    }
    if (/electron\.launch\(/.test(src) && !/cleanupOwnedDirs\(/.test(src)) {
      offenders.push(`${f}: launch 了但没调用 cleanupOwnedDirs`);
    }
  }
  assert.deepEqual(offenders, [], `这些自建 launch 仍会留临时目录：\n  ${[...new Set(offenders)].join("\n  ")}`);
});

await test("cleanupOwnedDirs 拒绝临时目录之外、以及不含本次 runId 的路径", async () => {
  const { cleanupOwnedDirs } = await import(path.resolve("scripts/e2e-harness.mjs"));
  assert.throws(
    () => cleanupOwnedDirs({ userData: "/etc/passwd", passed: true, runId: "nope" }),
    /拒绝非临时目录/,
  );
  assert.throws(
    () => cleanupOwnedDirs({
      userData: path.join(os.tmpdir(), "cortex-other-ud"),
      passed: true,
      runId: "mine",
    }),
    /不含本次 runId/,
  );
});

await test("跑批层要按'本次新增'兜底清理（覆盖自建 launch 的脚本）", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  assert.match(src, /snapshotTmpDirs/, "需要记录跑批前的快照");
  assert.match(src, /!tmpBefore\.has\(d\)/, "只删本次新增，不碰上次的失败现场");
  assert.match(src, /临时目录：清理/, "清理量要可见，否则没人维护它");
  assert.match(src, /cerebro-e2e/, "兜底必须认 electron-e2e 的旧命名，否则它永远漏网");
});

/* ═══════════ ⑩ 失败要指对方向 ═══════════ */

/**
 * ## 这条来自最贵的一次误判
 *
 * 同一批里三项"跑批失败、单跑通过"，且跑批耗时是单跑的 5–25 倍：
 *   cost 810s vs 49s / plan 314s vs 211s / boundary 1052s vs 41s
 *
 * 我一开始盯着断言查代码 —— 方向就错了。真实原因是上游网关在连续
 * 调用后限流变慢，把等待推过了超时阈值。
 *
 * 所以跑批必须能区分"看起来像坏了"和"真的坏了"：
 *   · 跑前预检网关速度
 *   · 失败的项按耗时是否远超预估，分成"查代码"与"先查网关"
 *
 * 注意：分组**不改变通过与否**。通过就是通过，不能因为"我觉得是环境"
 * 就放过一个真实失败 —— 那会变成另一种假绿。
 */
await test("跑批必须做网关预检（先知道环境是否适合跑）", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  assert.match(src, /probeGateway/, "应有网关预检");
  assert.match(src, /健康区间|网关正常/, "预检结果要明确告知用户");
});

await test("慢速环境下的失败要单独标注，但仍算失败", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  assert.match(src, /suspectedEnv/, "要有环境嫌疑标记");
  assert.match(src, /先查网关|疑似环境/, "汇总里要指对方向");
  /* 关键：标注不能让它变成"通过"。 */
  assert.match(src, /envSuspect[\s\S]{0,900}?process\.exit\(1\)/,
    "疑似环境也必须非零退出，不能变成放行");
});

await test("预检可跳过（调试时不想多等一次调用）", () => {
  const src = readFileSync(path.join(ROOT, "scripts", "e2e-batch.mjs"), "utf8");
  assert.match(src, /--no-probe/, "要能跳过预检");
});

/**
 * 全目录扫描：任何 verify/e2e 脚本把"跳过"当通过都要拦。
 *
 * ## 为什么要扫全目录而不只 *-e2e.mjs
 *
 * 之前的门禁只扫 `*-e2e.mjs`，于是漏掉了
 * `verify-command-semantics-e2e.mjs` —— 它名字里带 e2e 但结尾不是
 * `-e2e.mjs`（是 `-semantics-e2e.mjs`），`skipped > 0` 时仍 exit(0)。
 *
 * 它不在默认跑批批次里，所以从没暴露过。这正是"清单式门禁"的通病：
 * 只护住你想到的那些，漏掉的那个悄无声息。
 *
 * 改成扫整个 scripts 目录，将来新增脚本自动被覆盖。
 */
await test("任何脚本都不得把'跳过'当通过（扫全目录）", () => {
  const dir = path.join(ROOT, "scripts");
  const offenders = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".mjs")) continue;
    /* 跳过门禁自己与 harness（它们本来就在讲这件事）。 */
    if (f === "verify-e2e-batch.mjs" || f === "e2e-harness.mjs") continue;
    const src = readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ");
    /**
     * 找"跳过/skip/未就绪"之后 150 字符内紧跟 exit(0) 的。
     * 这是假绿最典型的形状：说了一声跳过，然后返回成功。
     */
    if (/(跳过|未就绪|SKIP|skip)[\s\S]{0,150}?process\.exit\(0\)/.test(src)) {
      offenders.push(f);
    }
  }
  assert.deepEqual(
    offenders, [],
    `这些脚本把跳过当通过，会让跑批/CI 假绿：\n  ${offenders.join("\n  ")}`,
  );
});

console.log("\n跑批机制门禁完成");
