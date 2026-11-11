/**
 * 门禁：观察式续跑记录（observe-only ledger）。
 *
 * ## 要证明的
 *
 * ① 纯函数层（planObserveRerun 的分桶与静默规则）：
 *   · 全部达标 → null（零噪音：健康状态不产生任何记录）
 *   · unmet 入 wouldRerun、errored 入 wouldRecheck（两种失败两种处置，
 *     重跑工作和修验证器不是一回事）
 *   · 手动覆盖后生效（用户终审过的不再打扰）
 *   · running / unknown 不入桶（还在验的不判；模型没说的不是"没做成"）
 *
 * ② 接线层（防"函数对、接线错"——本仓库最高频缺陷）：
 *   剥掉注释断言 ChatPage 的观察 effect：
 *   · 确实调用 planObserveRerun 和 goalObserveAppend
 *   · effect 体内**不存在** rt.send —— observe 层任何一处重发都会
 *     把"只记录"变成"自动执行"，这条是本门禁存在的理由
 *   · 全 met 短路（null 之后 return）确实在 append 之前
 *
 * ③ 存储层（真实 fs）：
 *   · 追加 → 读回一致；坏行跳过；1MB 裁剪保最新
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

/* ── 转译真源码 ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-goalobs-"));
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
const observe = await import(pathToFileURL(build("electron/plugins/enterprise/goal-observe.ts", "goal-observe.mjs")).href);
const { planObserveRerun } = goal;
const { GoalObserveStore } = observe;

/* ══════════ ① planObserveRerun ══════════ */
console.log("\n── 分桶与静默 ──");

check("全部达标 → null（零噪音，一条记录也没有）", () => {
  const r = planObserveRerun(
    [{ text: "构建过", check: "npm run build" }, { text: "界面正常" }],
    ["met", "met"],
  );
  assert.equal(r, null);
});

check("unmet 入 wouldRerun（带标准原文与命令）", () => {
  const r = planObserveRerun(
    [{ text: "构建过", check: "npm run build" }],
    ["unmet"],
  );
  assert.ok(r);
  assert.equal(r.wouldRerun.length, 1);
  assert.equal(r.wouldRerun[0].text, "构建过");
  assert.equal(r.wouldRerun[0].check, "npm run build");
  assert.equal(r.wouldRecheck.length, 0);
});

check("errored 入 wouldRecheck，不混进 wouldRerun", () => {
  const r = planObserveRerun(
    [{ text: "构建过", check: "npm run build" }, { text: "超时了", check: "slow-cmd" }],
    ["met", "errored"],
  );
  assert.ok(r);
  assert.equal(r.wouldRerun.length, 0);
  assert.equal(r.wouldRecheck.length, 1);
  assert.equal(r.wouldRecheck[0].key, "c2");
});

check("混合 unmet + errored 两桶各自归位", () => {
  const r = planObserveRerun(
    [{ text: "A", check: null }, { text: "B", check: "x" }],
    ["unmet", "errored"],
  );
  assert.ok(r);
  assert.equal(r.wouldRerun.length, 1);
  assert.equal(r.wouldRecheck.length, 1);
});

check("手动覆盖为 met 后不再入桶（用户终审过的不打扰）", () => {
  const r = planObserveRerun([{ text: "A", check: null }], ["unmet"], { c1: true });
  assert.equal(r, null);
});

check("手动覆盖为 unmet 后照常入桶", () => {
  const r = planObserveRerun([{ text: "A", check: null }], ["met"], { c1: false });
  assert.ok(r);
  assert.equal(r.wouldRerun.length, 1);
});

check("running 不入桶（还在验的不判）", () => {
  const r = planObserveRerun([{ text: "A", check: "x" }], ["running"]);
  assert.equal(r, null);
});

check("unknown 不入桶（模型没说 ≠ 没做成）", () => {
  const r = planObserveRerun([{ text: "A", check: null }], ["unknown"]);
  assert.equal(r, null);
});

/* ══════════ ② 接线：observe 不得携带执行权 ══════════ */
console.log("\n── 接线断言（剥注释后检查 ChatPage）──");

const chatSrc = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8");
/**
 * 剥注释（与 AGENTS.md §7 同法）：注释里的措辞不算接线。
 * 顺序：先去块注释再去行注释——字符串里的 // 少见且此处可接受。
 */
const strip = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

const bare = strip(chatSrc);

check("观察 effect 调用了 planObserveRerun", () => {
  assert.ok(bare.includes("planObserveRerun("), "剥注释后必须还能找到调用");
});

check("观察 effect 调用了 goalObserveAppend（记录真实落盘）", () => {
  assert.ok(bare.includes("goalObserveAppend("));
});

check("观察 effect 之后没有 rt.send（observe ≠ auto，执行权不在观察层）", () => {
  const idx = bare.indexOf("observedGoalRef");
  assert.ok(idx > 0, "找不到观察层代码");
  const seg = bare.slice(idx, idx + 4000);
  assert.ok(!seg.includes("rt.send"), "观察层代码段里出现了 rt.send——这会把 observe 变成自动续跑");
});

check("全 met 短路在 append 之前（null 时不产生任何调用）", () => {
  const idx = bare.indexOf("const plan = planObserveRerun");
  const app = bare.indexOf("goalObserveAppend", idx);
  const guard = bare.indexOf("if (!plan) return;", idx);
  assert.ok(idx > 0 && app > idx && guard > idx && guard < app, "短路必须在 append 之前");
});

/* ══════════ ③ 存储层（真实 fs）══════════ */
console.log("\n── JSONL 存储（真实 fs）──");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-gobs-fs-"));
const file = path.join(dir, "goal-observe.jsonl");

check("追加 → 读回一致（时间戳由主进程盖）", () => {
  const store = new GoalObserveStore(file);
  const e1 = store.append({
    conversationId: "conv-1", objective: "修构建",
    wouldRerun: [{ key: "c1", text: "构建过", check: "npm run build", status: "unmet" }],
    wouldRecheck: [],
  });
  assert.ok(e1.at, "append 必须盖时间戳");
  const back = store.list();
  assert.equal(back.length, 1);
  assert.equal(back[0].objective, "修构建");
  assert.equal(back[0].wouldRerun[0].check, "npm run build");
});

check("最新在前；解析失败的坏行跳过", () => {
  /* 坏行也带换行——真实场景是部分写入（崩溃截断），appendFileSync 场景下
     少见，但 ledger 语义要求任何一行损坏不影响其余行。 */
  fs.appendFileSync(file, '{"broken json\n', "utf8");
  fs.appendFileSync(file, JSON.stringify({
    at: "2026-01-01T00:00:00Z", conversationId: "conv-2", objective: "第二条",
    wouldRerun: [], wouldRecheck: [],
  }) + "\n", "utf8");
  const back = new GoalObserveStore(file).list();
  assert.equal(back[0].objective, "第二条");
  assert.equal(back.length, 2);
});

check("超限裁剪保最新（1MB → 512KB）", () => {
  const bigFile = path.join(dir, "trim.jsonl");
  const store = new GoalObserveStore(bigFile);
  const filler = "x".repeat(2000);
  for (let i = 0; i < 600; i++) {
    store.append({ conversationId: `c-${i}`, objective: filler, wouldRerun: [], wouldRecheck: [] });
  }
  const size = fs.statSync(bigFile).size;
  assert.ok(size <= 1024 * 1024, `裁剪后仍超 1MB：${size}`);
  const back = store.list(5);
  assert.equal(back.length, 5, "裁剪后最新记录仍在");
  /* 最老的是 c-0..c-N 之一？——保最新即可，首条不应是最早那批 */
  assert.ok(!back.some((e) => e.conversationId === "c-0"), "最老记录应被裁掉");
});

console.log(`\n${fails === 0 ? "✅ 全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
