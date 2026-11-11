/**
 * 门禁：目标模式验证命令 + 三态判定（纯函数层）。
 *
 * ## 要证明的四件事（全部来自真实教训，不是凑数）
 *
 * 1. **模型打 [x] 改不了宿主判定** —— 命令退出码非 0 时必须未达标。
 *    这是这次改造的核心主张："完成"不归模型说。
 * 2. **命令过了就是过了** —— 退出码 0 时，模型没打勾也必须达标。
 *    反向同样成立：判定与模型自评无关。
 * 3. **验不了 ≠ 未达标** —— 命令跑不起来（空命令/超时/工作区不可用）
 *    必须记 errored。LobeHub verify.ts 的硬规则：验证器故障混进交付
 *    判定会引发盲修轮 + 用户误判。
 * 4. **旧存盘不丢** —— 存量会话的 string[] 读出来必须是
 *    { text, check: undefined }，老会话打开标准还在、行为不变。
 *
 * ## 为什么只测纯函数层
 *
 * evaluateCriterion / loadCriteria / runGoalCheck 的拒绝路径都是确定性
 * 纯逻辑。UI 层（在验/验不了徽标）走既有 verify-modes 的 Electron e2e
 * 模式，本门禁不重复；runGoalCheck 的真实 spawn 用一个 1 秒退出的
 * node 进程验证 happy path，不启 Electron。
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
    fails++;
    console.log(`❌ ${label}  ${e.message}`);
  }
};

/* ── 转译真源码（与 verify-modes 同法：断言打进打包产物，不靠手抄） ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-goalcheck-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const goal = await import(pathToFileURL(build("src/goal.ts", "goal.mjs")).href);
const goalCheck = await import(pathToFileURL(build("electron/plugins/enterprise/goal-check.ts", "goal-check.mjs")).href);

const {
  normalizeCriterion, evaluateCriterion, goalProgress, statusLabel,
  loadCriteria, saveCriteria, parseGoalDraft, formatGoalPrompt,
} = goal;
const { runGoalCheck } = goalCheck;

/* ══════════ ① 模型自评不能覆盖宿主判定 ══════════ */
console.log("\n── 判定优先级 ──");

check("退出码 1 + 模型打 [x] → 未达标（模型插不了队）", () => {
  const s = evaluateCriterion({
    exitCode: 1, errored: false, selfVerdict: "met",
    manual: {}, key: "c1",
  });
  assert.equal(s, "unmet");
});

check("退出码 0 + 模型没打勾 → 达标", () => {
  const s = evaluateCriterion({
    exitCode: 0, errored: false, selfVerdict: "unknown",
    manual: {}, key: "c1",
  });
  assert.equal(s, "met");
});

check("无命令 → 模型自评生效（met）", () => {
  assert.equal(
    evaluateCriterion({ exitCode: null, errored: false, selfVerdict: "met", manual: {}, key: "c1" }),
    "met",
  );
});

check("无命令 + 模型没说 → 待定（不冤枉也不放水）", () => {
  assert.equal(
    evaluateCriterion({ exitCode: null, errored: false, selfVerdict: "unknown", manual: {}, key: "c1" }),
    "unknown",
  );
});

check("用户手动覆盖最高：命令过了但用户说不达标 → 不达标", () => {
  assert.equal(
    evaluateCriterion({ exitCode: 0, errored: false, selfVerdict: "met", manual: { c1: false }, key: "c1" }),
    "unmet",
  );
});

check("用户手动覆盖最高：命令没过但用户说过了 → 达标", () => {
  assert.equal(
    evaluateCriterion({ exitCode: 1, errored: false, selfVerdict: "unmet", manual: { c1: true }, key: "c1" }),
    "met",
  );
});

/* ══════════ ② errored 是独立状态 ══════════ */
console.log("\n── errored（验不了）──");

check("命令跑不起来 → errored，不算未达标", () => {
  const s = evaluateCriterion({
    exitCode: null, errored: true, selfVerdict: "met",
    manual: {}, key: "c1",
  });
  assert.equal(s, "errored");
});

check("errored 不计入 met/unmet/pending 统计，单独成列", () => {
  const p = goalProgress(["errored", "met", "unknown", "unmet"]);
  assert.equal(p.errored, 1);
  assert.equal(p.met, 1);
  assert.equal(p.pending, 1);
  assert.equal(p.total, 4);
});

check("errored 的中文标签是「验不了」不是「未达标」", () => {
  assert.equal(statusLabel("errored"), "验不了");
});

/* ══════════ ③ 存盘兼容 ══════════ */
console.log("\n── 旧格式兼容 ──");

check("旧 string[] 存盘读出 { text, check: undefined }（老会话不丢标准）", () => {
  const mockStore = {
    data: {},
    getItem(k) { return this.data[k] ?? null; },
    setItem(k, v) { this.data[k] = v; },
  };
  mockStore.data["cortex.criteria.conv-1"] = JSON.stringify(["界面无报错", "文档已更新"]);
  const loaded = loadCriteria(mockStore, "conv-1");
  assert.deepEqual(loaded, [
    { text: "界面无报错" },
    { text: "文档已更新" },
  ]);
});

check("新格式存盘：纯文本条目存字符串，带命令条目存对象", () => {
  const mockStore = {
    data: {},
    getItem(k) { return this.data[k] ?? null; },
    setItem(k, v) { this.data[k] = v; },
  };
  saveCriteria(mockStore, "conv-2", [
    { text: "构建通过", check: "npm run build" },
    { text: "日志干净" },
  ]);
  assert.deepEqual(JSON.parse(mockStore.data["cortex.criteria.conv-2"]), [
    { text: "构建通过", check: "npm run build" },
    "日志干净",
  ]);
});

check("新格式读回：check 原样保留", () => {
  const mockStore = {
    data: {},
    getItem(k) { return this.data[k] ?? null; },
    setItem(k, v) { this.data[k] = v; },
  };
  mockStore.data["cortex.criteria.conv-3"] = JSON.stringify([
    { text: "构建通过", check: "npm run build" },
  ]);
  const loaded = loadCriteria(mockStore, "conv-3");
  assert.equal(loaded[0].text, "构建通过");
  assert.equal(loaded[0].check, "npm run build");
});

/* ══════════ ④ 粘贴导入识别行尾命令 ══════════ */
console.log("\n── parseGoalDraft 行尾命令 ──");

check("「- 标准 `命令`」解析出 check", () => {
  const d = parseGoalDraft("目标：修好构建\n- 构建通过 `npm run build`\n- 界面无报错");
  assert.equal(d.criteria[0].text, "构建通过");
  assert.equal(d.criteria[0].check, "npm run build");
  assert.equal(d.criteria[1].text, "界面无报错");
  assert.equal(d.criteria[1].check, undefined);
});

check("行中的反引号代码不算命令（只认行尾一段）", () => {
  const d = parseGoalDraft("- 使用 `npm run build` 构建通过");
  assert.equal(d.criteria[0].check, undefined);
});

/* ══════════ ⑤ 提示词契约 ══════════ */
console.log("\n── 提示词 ──");

check("带命令的标准不出现在模型提示词的验收块要求里", () => {
  const p = formatGoalPrompt("修好构建", [
    { text: "构建通过", check: "npm run build" },
    { text: "界面无报错" },
  ]);
  assert.ok(p.includes("不用你自评"), "提示词必须告知模型带命令标准免自评");
  assert.ok(!p.includes("npm run build"), "命令本身不能进提示词（执行权在宿主）");
});

check("无任何命令时不加额外说明（老目标行为不变）", () => {
  const p = formatGoalPrompt("修好构建", [{ text: "界面无报错" }]);
  assert.ok(!p.includes("不用你自评"));
});

/* ══════════ ⑥ runGoalCheck 真实 spawn ══════════ */
console.log("\n── 宿主执行（真实 spawn）──");

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-gc-ws-"));

check("空命令拒绝且 errored", async () => {
  const r = await runGoalCheck("  ", ws);
  assert.equal(r.errored, true);
  assert.equal(r.exitCode, null);
  assert.ok(r.rejected);
});

check("工作区为 null 拒绝且 errored", async () => {
  const r = await runGoalCheck("node -v", null);
  assert.equal(r.errored, true);
  assert.ok(r.rejected === "workspace");
});

check("退出码 0 → met 证据链（exitCode=0, errored=false）", async () => {
  const r = await runGoalCheck("node -e \"process.exit(0)\"", ws);
  assert.equal(r.errored, false);
  assert.equal(r.exitCode, 0);
});

check("退出码 1 → unmet 证据链", async () => {
  const r = await runGoalCheck("node -e \"process.exit(1)\"", ws);
  assert.equal(r.errored, false);
  assert.equal(r.exitCode, 1);
});

check("stdout 捕获（4KB 截断上限内的正常输出）", async () => {
  const r = await runGoalCheck("node -e \"console.log('goal-check-ok')\"", ws);
  assert.ok(r.stdout.includes("goal-check-ok"));
  assert.equal(r.errored, false);
});

check("不存在的命令 → errored（不是 unmet）", async () => {
  const r = await runGoalCheck("definitely-not-a-real-cmd-xyz --version", ws);
  assert.equal(r.errored, true, `reason=${r.reason}`);
  assert.equal(r.exitCode, null);
});

console.log(`\n${fails === 0 ? "✅ 全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
