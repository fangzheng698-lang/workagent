/**
 * 折叠决策门禁 —— 直接 import 真代码验证，不手抄判据。
 *
 * ## 为什么必须 import 而不是复制
 *
 * `scripts/unit.test.mjs` 里有些测试是"抄一份逻辑再测"（因为 Composer 是
 * .tsx，node 直跑不了）。那种做法有个致命问题：**真代码改了，抄的那份
 * 不会跟着改，测试照样绿**。测的是化石，不是现状。
 *
 * `disclosure-choice.ts` 是零依赖纯 TS，可以 `--experimental-strip-types`
 * 直接 import。所以这里测的是**运行时真正执行的那份**。
 *
 * ## 这个文件守的核心命题
 *
 * 「自动折叠有 3 秒最短可见时长」这个改动，本身很简单；
 * 难的是它引入了**与用户操作的竞态**：3 秒窗口内用户点开，
 * 定时器到点还能不能折？折了就是"我明明点开了它自己又收起来"。
 *
 * 所以下面每一条都在钉一个"不许折"的理由。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  COLLAPSED_SUMMARY_LINES,
  MIN_VISIBLE_MS,
  beginAutoCollapse,
  cancelAutoCollapse,
  clearAutoCollapse,
  collapsedSummary,
  shouldCollapseNow,
  emptyDisclosureState,
  setChoice,
  setReading,
  resolveOpen,
} from "../src/disclosure-choice.ts";

/* ═══════════ ① 最短可见时长 ═══════════ */

test("刚进入待折叠，不许折（哪怕定时器被提前触发）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({ pending, hasChoice: false, reading: false, now: 1000 });
  assert.equal(r.collapse, false);
  assert.equal(r.reason, "too-early");
});

test("差 1 毫秒也不折（边界是闭区间下界）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: false,
    now: 1000 + MIN_VISIBLE_MS - 1,
  });
  assert.equal(r.collapse, false);
});

test("刚好到 3 秒可以折", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: false,
    now: 1000 + MIN_VISIBLE_MS,
  });
  assert.equal(r.collapse, true);
});

test("3 秒下限是 3000ms（对齐 Claude Code v2.1.152）", () => {
  assert.equal(MIN_VISIBLE_MS, 3000);
});

test("可以传更短的下限（便于测试与将来调整）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: false,
    now: 1500, minVisibleMs: 400,
  });
  assert.equal(r.collapse, true);
});

/* ═══════════ ② 竞态：用户先动了手 ═══════════ */

test("★用户已表过态 → 绝不自动折（哪怕等够了 3 秒）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: true, reading: false,
    now: 1000 + 10 * MIN_VISIBLE_MS,  // 等了 30 秒
  });
  assert.equal(r.collapse, false);
  assert.equal(r.reason, "choice");
});

test("★用户正在阅读 → 绝不自动折（哪怕等够了 3 秒）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: true,
    now: 1000 + 10 * MIN_VISIBLE_MS,
  });
  assert.equal(r.collapse, false);
  assert.equal(r.reason, "reading");
});

test("手动操作会取消待折叠任务（不是靠 hasChoice 侥幸挡住）", () => {
  const pending = beginAutoCollapse(1000);
  assert.equal(pending.pending, true);
  const cancelled = cancelAutoCollapse(pending);
  assert.equal(cancelled.pending, false);
  /* 没有待办时，算不算到时间都不折 —— 因为压根没这事了。 */
  const r = shouldCollapseNow({
    pending: cancelled, hasChoice: false, reading: false,
    now: 1000 + MIN_VISIBLE_MS,
  });
  assert.equal(r.collapse, false);
  assert.equal(r.reason, "no-pending");
});

test("取消是幂等的（重复调用不报错、状态不变）", () => {
  const cleared = clearAutoCollapse();
  assert.equal(cancelAutoCollapse(cleared).pending, false);
  assert.equal(cancelAutoCollapse(cancelAutoCollapse(cleared)).pending, false);
});

/* ═══════════ ③ 与既有三层模型的一致性 ═══════════ */

/**
 * 这几条验的是"新逻辑没有破坏 `disclosure-choice` 的硬约束"：
 * 显式选择 > 阅读保护 > 自动默认，三者互不写入。
 */
test("显式选择优先于阅读保护（用户明确操作说了算）", () => {
  let st = emptyDisclosureState();
  st = setChoice(st, "t1", false);   // 用户要求收起
  st = setReading(st, "t1", true);   // 同时焦点在内
  /* 显式选择层级更高 —— 否则会出现"点了收起收不起来"的死角。 */
  assert.equal(resolveOpen("t1", true, st), false);
});

test("阅读保护只影响当前，不写成永久选择", () => {
  let st = emptyDisclosureState();
  st = setReading(st, "t1", true);
  assert.equal(resolveOpen("t1", false, st), true, "正在读 → 展开");

  st = setReading(st, "t1", false);  // 离开
  /* 关键：离开后立刻回到自动默认，而不是记住"曾经读过"。 */
  assert.equal(resolveOpen("t1", false, st), false, "离开后回到自动默认");
  assert.equal(st.choices.has("t1"), false, "阅读不该产生 choice");
});

test("不同轮次互不影响（同一工具名在不同 turn 是两层）", () => {
  let st = emptyDisclosureState();
  st = setChoice(st, "turn-a", false);
  assert.equal(resolveOpen("turn-a", true, st), false);
  assert.equal(resolveOpen("turn-b", true, st), true, "另一轮不受影响");
});

/* ═══════════ ④ 时钟异常 ═══════════ */

/**
 * NTP 往回校时，`now - since` 会是负数。
 *
 * 现在的判据 `elapsed < min` 会因此返回"不折"—— 方向是对的。
 * 但这是**巧合式的正确**：如果哪天有人把它改成 `elapsed <= min` 或
 * `Math.abs()`，负值就会被判成"等够了"。
 * 所以钉一条测试，把这个行为变成契约。
 */
test("系统时钟回拨（now < since）时不折", () => {
  const pending = beginAutoCollapse(10_000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: false,
    now: 5_000,  // 回拨了 5 秒
  });
  assert.equal(r.collapse, false, "时钟回拨不该导致立即折叠");
});

/* ═══════════ ⑥ reason 必须是结构化代码，不是给人看的文案 ═══════════ */

/**
 * ## 这条来自我在接入 UI 时踩的坑
 *
 * 第一版 `shouldCollapseNow` 返回 `reason: "用户正在阅读"` 这样的中文。
 * 调用方要判断"这种情况该重新排期还是彻底作罢"，只能写
 *
 *     verdict.reason.includes("正在阅读")
 *
 * —— 文案改一个字，行为就静默失效。而且中文文案本身不该承担控制流。
 *
 * 现在返回 "no-pending" / "choice" / "reading" / "too-early" / "ok" / "none"。
 */
test("reason 是稳定的枚举码，不是中文文案", () => {
  const allowed = new Set(["none", "no-pending", "choice", "reading", "too-early", "ok"]);
  const samples = [
    { pending: clearAutoCollapse(), hasChoice: false, reading: false, now: 0 },
    { pending: beginAutoCollapse(0), hasChoice: true, reading: false, now: 9e9 },
    { pending: beginAutoCollapse(0), hasChoice: false, reading: true, now: 9e9 },
    { pending: beginAutoCollapse(0), hasChoice: false, reading: false, now: 0 },
    { pending: beginAutoCollapse(0), hasChoice: false, reading: false, now: 9e9 },
  ];
  for (const s of samples) {
    const r = shouldCollapseNow(s);
    assert.ok(allowed.has(r.reason), `reason 必须是枚举码，实际得到 "${r.reason}"`);
    assert.equal(typeof r.detail, "string", "detail 才是给人看的");
    assert.ok(r.detail.length > 0);
  }
});

test("reading 与 choice 必须能被区分（决定调用方是否重新排期）", () => {
  const reading = shouldCollapseNow({
    pending: beginAutoCollapse(0), hasChoice: false, reading: true, now: 9e9,
  });
  const choice = shouldCollapseNow({
    pending: beginAutoCollapse(0), hasChoice: true, reading: false, now: 9e9,
  });
  /* 两者都不折，但原因不同：reading 会自己消失，choice 不会。 */
  assert.equal(reading.collapse, false);
  assert.equal(choice.collapse, false);
  assert.equal(reading.reason, "reading");
  assert.equal(choice.reason, "choice");
  assert.notEqual(reading.reason, choice.reason);
});


/**
 * 把 4 个输入组合穷举一遍，防止将来加条件时漏掉某条分支。
 * 这类"表驱动"断言比逐个场景写更抗改动。
 */
/* ═══════════ ⑦ 决策表全覆盖 ═══════════ */

test("折叠摘要上限是 10 行，且不改原文", () => {
  assert.equal(COLLAPSED_SUMMARY_LINES, 10); // 工具函数仍保留；思考块不再用它摊正文
  const lines = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行`);
  const full = lines.join("\n");
  const s = collapsedSummary(full);
  assert.equal(s.truncated, true);
  assert.equal(s.total, 14);
  assert.equal(s.hidden, 4);
  assert.equal(s.text.split("\n").length, 10);
  assert.equal(s.text, lines.slice(0, 10).join("\n"));
  /* 原文必须原样留下：摘要函数不能就地截断调用方的字符串。 */
  assert.equal(full.split("\n").length, 14);
});

test("刚好 10 行不截断，第 11 行才截", () => {
  const ten = Array.from({ length: 10 }, () => "x").join("\n");
  const exact = collapsedSummary(ten);
  assert.equal(exact.truncated, false);
  assert.equal(exact.hidden, 0);
  assert.equal(exact.text, ten);

  const eleven = `${ten}\n多出来`;
  const over = collapsedSummary(eleven);
  assert.equal(over.truncated, true);
  assert.equal(over.hidden, 1);
  assert.equal(over.text.split("\n").at(-1), "x");
});

test("空行计入 10 行（摘要不能把分段挤掉）", () => {
  const text = ["一", "", "二", "", "三", "四", "五", "六", "七", "八", "九"].join("\n");
  const s = collapsedSummary(text);
  assert.equal(s.truncated, true);
  assert.equal(s.text.split("\n").filter((l) => l === "").length, 2);
  assert.equal(s.hidden, 1);
});

test("ProcessBlock 不再用 touched 粘住折叠（必须走 disclosure-choice）", () => {
  const src = readFileSync(new URL("../src/components.tsx", import.meta.url), "utf8");
  const start = src.indexOf("function ProcessBlock");
  const end = src.indexOf("export function AgentRunBlock");
  assert.ok(start > 0 && end > start, "找不到 ProcessBlock");
  const body = src.slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  assert.equal(/\btouched\b/.test(body), false, "touched 会把看过永久化成不折叠");
  assert.match(body, /resolveOpen\(/, "开合必须问共享模型，不能本地 useState 说了算");
  assert.match(body, /setChoice\(/, "点击必须写成显式选择");
  assert.equal(/collapsedSummary\(/.test(body), false, "思考块折叠态不再摊 10 行摘要");
  assert.equal(/process-more/.test(body), false, "折叠态不再另起一行写还有 N 行");
  assert.match(body, /open && !indicatorOnly/, "全文只在用户点开后渲染");
  assert.match(body, /disclosureKey\("thinking"/, "思考层的 key 必须与轮次层分开");
});

test("决策表：pending × hasChoice × reading 全组合", () => {
  const now = 100_000;
  const since = now - MIN_VISIBLE_MS - 1;  // 已超时

  const cases = [
    // pending, choice, reading, 期望, 说明
    [false, false, false, false, "无待办"],
    [true, false, false, true, "超时且没人动 → 折"],
    [true, true, false, false, "用户表态 → 不折"],
    [true, false, true, false, "正在读 → 不折"],
    [true, true, true, false, "又表态又在读 → 不折"],
  ];

  for (const [pending, hasChoice, reading, want, desc] of cases) {
    const r = shouldCollapseNow({
      pending: pending ? { pending: true, since } : clearAutoCollapse(),
      hasChoice, reading, now,
    });
    assert.equal(r.collapse, want, `${desc}：期望 ${want}，实际 ${r.collapse}（${r.reason}）`);
  }
});
