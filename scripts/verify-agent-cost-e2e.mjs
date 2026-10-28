/**
 * token 计量**真实上屏**验证。
 *
 * ## 要证明的命题
 *
 * `details[].usage.totalTokens` 早就有数字（实测 40834/41337），但
 * 数据能拿到 ≠ 界面上看得到。改造前 blocks 是 usePiRuntime 的内部
 * state，ChatPage 摸不到 —— 用量到了前端却没有落点，UI 上什么都没有。
 *
 * 这条验证要看到的是**DOM 里真的出现了成本徽标**，而且数字不是 0、
 * 不是"—"（那说明统计链路还是断的）。
 *
 * ## 为什么必须查 DOM 而不能只断言 attachAgentCost 被调用
 *
 * "调用过"和"显示出来"之间还隔着：块有没有找到、字段有没有被渲染、
 * CSS 有没有把它藏掉。只验调用等于验了一半。
 *
 * ## 启动与 UI 操作走 e2e-harness
 *
 * 每个 E2E 各写一遍 launch/等就绪/关窗口，flag 与判据必然会漂移。
 * 统一到 harness 之后，这里只留"这次要验什么"。
 */
import * as path from "node:path";
import * as fs from "node:fs";
import { launchApp, runE2E, switchToAgentsMode, sendMessage, waitFor } from "./e2e-harness.mjs";

await runE2E("成本上屏", async (c) => {
  const { page, ws, close, ready } = await launchApp({ tag: "cost" });

  try {
    if (!ready) {
      c.skip("runtime 就绪", "75s 内未拿到 workspace（环境问题，非被测逻辑）");
      return;
    }

    /**
     * 走真实 UI 全链路。任一步失败都报"未验证"而不是继续断言 ——
     * 否则会在"消息根本没发出去"的状态下断言产物存在，得出误导结论。
     */
    if (!await switchToAgentsMode(page, "主管调度")) {
      c.skip("切到多 Agent 模式", "未找到「+」/「模式」/「多 Agent」入口");
      return;
    }

    const sent = await sendMessage(
      page,
      "分别生成 out/k1.md 说明缓存一致性、out/k2.md 说明分布式锁，各至少一段，必须真实落盘。",
    );
    if (!sent) {
      /* 这一条极其重要：没发出去的话，后面所有断言都会以奇怪的方式失败。 */
      c.ok("消息真的发出去了（输入框已清空）", false, "Enter 未被处理 —— 后续断言无意义");
      return;
    }
    c.ok("消息真的发出去了（输入框已清空）", true);

    /* 等成本徽标出现（协作跑完才回填）。 */
    const costText = await waitFor(
      () => page.evaluate(() =>
        document.querySelector(".agent-run-cost")?.textContent?.trim() ?? "").catch(() => ""),
      { timeoutMs: 420_000 },
    );

    c.ok("DOM 里出现了成本徽标", Boolean(costText), costText || "未出现 —— 用量仍未上屏");
    c.ok(
      "徽标里是真实 token 数（不是 0、不是 —）",
      Boolean(costText) && /[1-9]/.test(costText) && !/^—/.test(costText),
      costText ?? "",
    );
    c.ok("徽标带成本倍数口径", /×|x/i.test(costText ?? ""), costText ?? "");

    /* 产物落盘（磁盘证据，不信返回值） */
    const outDir = path.join(ws, "out");
    const files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
    c.ok("产物真实落盘", files.length > 0, files.join(", ") || "空");
  } finally {
    await close();
  }
});
