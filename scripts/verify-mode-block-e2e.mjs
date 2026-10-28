/**
 * 模式统一 + 结果回传的**真实链路**验证。
 *
 * ## 要证明的核心命题
 *
 * 改造前：agents 模式跑完只 `notify()` 一条提示，`return` 结束 ——
 * 主会话的模型**完全不知道协作发生过**。这是"孤立入口"的症状：
 * 结果只进 UI，不进模型上下文，不能追问、切走即丢。
 *
 * 这条验证要看到：协作结束后**会话里真的多了内容**，且含协作结果
 * （拓扑、完成数、产物路径）。
 *
 * ## 为什么不能只断言"rt.send 被调用过"
 *
 * 那只能证明代码路径走到了，不能证明模型收到可用的东西。
 * 所以读**真实的会话文件**（`snapshot().session.file`）。
 *
 * ## 启动与 UI 操作走 e2e-harness
 *
 * 早期版本在这里内联写了一套 launch + 逐层 if/else 点菜单 + 回车发送，
 * 三层嵌套且**没有 focus、没有验证"真的发出去了"**。结果是：菜单点完了，
 * 回车没被处理，脚本空等 7 分钟后报"产物为空 / 约束块未出现" ——
 * 全是误导性结论。
 *
 * 这些坑在 harness 的 `sendMessage` 里已经统一处理（focus + 清空校验），
 * 这里只留"这次要验什么"。
 */
import * as path from "node:path";
import * as fs from "node:fs";
import { launchApp, runE2E, switchToAgentsMode, sendMessage, waitFor } from "./e2e-harness.mjs";

await runE2E("模式统一 · 结果回到会话", async (c) => {
  const { page, ws, close, ready } = await launchApp({ tag: "mb" });

  try {
    if (!ready) {
      c.skip("runtime 就绪", "120s 内未拿到 workspace + runtimeReady");
      return;
    }
    console.log(`会话工作区：${ws}\n`);

    /* ═══════════ ① 走真实 UI 发一条多智能体任务 ═══════════ */

    console.log("【1】走真实 UI：agents 模式发一条，看结果是否进入会话");

    if (!await switchToAgentsMode(page, "主管调度")) {
      c.skip("切到多 Agent 模式", "未找到「+」/「模式」/「多 Agent」入口");
      return;
    }

    const sent = await sendMessage(
      page,
      "分别生成 out/a.md 说明幂等、out/b.md 说明不可变，各至少一段，必须真实落盘。",
    );
    if (!sent) {
      /* 没发出去的话，后面所有断言都会以奇怪方式失败 —— 立刻停下。 */
      c.ok("消息真的发出去了（输入框已清空）", false, "Enter 未被处理 —— 后续断言无意义");
      return;
    }
    c.ok("消息真的发出去了（输入框已清空）", true);

    /* ═══════════ ② 会话文件里必须出现约束块 ═══════════ */

    /**
     * 轮询会话文件直到出现「执行形态」。
     *
     * 为什么读文件而不是读 UI：UI 上那条提示条**改造前就有**，
     * 它不能证明结果进了模型上下文。会话文件才是模型真正看到的。
     */
    const sessionInfo = await page.evaluate(async () =>
      (await window.cerebro?.snapshot?.().catch(() => null))?.session ?? null);

    const sessionText = await waitFor(async () => {
      const info = await page.evaluate(async () =>
        (await window.cerebro?.snapshot?.().catch(() => null))?.session ?? null);
      const f = info?.file ?? sessionInfo?.file;
      if (!f || !fs.existsSync(f)) return null;
      const text = fs.readFileSync(f, "utf8");
      return /执行形态/.test(text) ? text : null;
    }, { timeoutMs: 420_000 });

    c.ok(
      "会话文件里出现了「执行形态」约束块",
      Boolean(sessionText),
      sessionText
        ? `${Math.round(sessionText.length / 1024)}KB`
        : "未出现 —— 说明结果仍未回到模型上下文",
    );

    if (sessionText) {
      c.ok("约束块带拓扑或完成数", /supervisor|个子任务成功|完成情况/.test(sessionText));
      c.ok("约束块带产物路径（模型可 read 细节）", /out\/[ab]\.md/.test(sessionText));
    }

    /* 产物落盘（磁盘证据，不信返回值） */
    const outDir = path.join(ws, "out");
    const files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
    c.ok("产物真实落盘", files.length > 0, files.join(", ") || "空");

    /* ═══════════ ③ 被拦回单干时必须明确告知 ═══════════ */

    console.log("\n【2】被拦回单干时，必须说明「不是协作」");

    /**
     * 这一条直接调 IPC —— 它验的是**后端形态判定**，不涉及 UI 路径，
     * 所以不需要走界面。与场景 ① 的"必须走 UI"不矛盾：验的东西不同。
     */
    const r = await page.evaluate(async () =>
      await window.cerebro.multiAgent({
        goal: "帮我看看这个变量为什么是 undefined",
        budgetMs: 60_000,
      }).catch((e) => ({ error: String(e).slice(0, 200) })));

    c.ok("判为 single", r?.shape?.kind === "single", `实际 ${r?.shape?.kind}`);
    c.ok("零 worker", (r?.messageCount ?? 0) === 0);
    c.ok(
      "带回禁止虚构协作的理由",
      /单智能体|普通对话/.test(r?.error ?? ""),
      (r?.error ?? "").slice(0, 60),
    );
  } finally {
    await close();
  }
});
