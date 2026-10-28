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

import {
  MIN_VISIBLE_MS,
  beginAutoCollapse,
  cancelAutoCollapse,
  clearAutoCollapse,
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
  assert.match(r.reason, /未到最短可见时长/);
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
  assert.match(r.reason, /用户已表态/);
});

test("★用户正在阅读 → 绝不自动折（哪怕等够了 3 秒）", () => {
  const pending = beginAutoCollapse(1000);
  const r = shouldCollapseNow({
    pending, hasChoice: false, reading: true,
    now: 1000 + 10 * MIN_VISIBLE_MS,
  });
  assert.equal(r.collapse, false);
  assert.match(r.reason, /正在阅读/);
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
  assert.match(r.reason, /无待折叠任务/);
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

/* ═══════════ ⑤ 决策表全覆盖 ═══════════ */

/**
 * 把 4 个输入组合穷举一遍，防止将来加条件时漏掉某条分支。
 * 这类"表驱动"断言比逐个场景写更抗改动。
 */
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
