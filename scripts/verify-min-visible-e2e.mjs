/**
 * 过程块的「最短可见时长」真实 UI 验证。
 *
 * ## ⚠️ 先纠正一个我自己的错误认知
 *
 * 我最初以为这条要防的是"**快轮次**一闪而过"。查了 `turnStartsOpen`
 * 才发现不成立：
 *
 *     automaticOpen = live || steps <= 4
 *
 * 只有 **steps > 4** 的轮次在结束后才会自动折叠。快轮次（1–2 步）
 * 本来就不折，不存在"一闪而过"。
 *
 * 所以 3 秒下限真正作用的场景是：
 *
 *   **一个 5+ 步的长轮次跑完了 → 本应立即收起 → 但用户刚看到"完成"
 *   那个状态，立刻就没了，看不到"它最后做了什么"。**
 *
 * 这决定了测试的构造方式：必须让轮次产生 **5 步以上**的过程，
 * 否则永远走不到折叠那条分支 —— 验了个不存在的行为。
 *
 * ## 判据为什么看 `.turn-process` 的 open class
 *
 * 那是折叠体真正展开的视觉信号（见 TurnView.tsx 的 className 拼装）。
 * 读内部 state 只能证明"变量值对"，不能证明用户看得见。
 */
import { launchApp, runE2E, sendMessage } from "./e2e-harness.mjs";

/** 读第一条过程块的展开状态与步骤数。 */
async function readProcessState(page) {
  return page.evaluate(() => {
    const el = document.querySelector(".turn-process");
    if (!el) return null;
    return {
      open: el.classList.contains("open"),
      bodyHidden: document.querySelector(".turn-process-body")?.hasAttribute("hidden") ?? null,
      steps: el.querySelectorAll(".tp-row").length,
      label: el.querySelector(".tp-label")?.textContent?.trim() ?? "",
    };
  }).catch(() => null);
}

await runE2E("过程块最短可见时长", async (c) => {
  const { page, close, ready } = await launchApp({ tag: "minvis" });

  try {
    if (!ready) {
      c.skip("runtime 就绪", "120s 内未就绪");
      return;
    }

    /**
     * ## 必须走真实 UI 发消息，不能直接调 IPC
     *
     * 第一版直接 `window.cerebro.multiAgent(...)`，过程块**根本没出现**。
     * 因为 `groupTurns` 以 `user` 块为 turn 起点 —— 没有用户消息就没有
     * turn，没有 turn 就没有 `.turn-process`。绕过后端能跑完，但拿不到
     * 要验的 DOM。
     *
     * ## 任务要够"重"
     *
     * 必须产生 5 步以上，否则 `steps <= 4` 会让它永远不折，
     * 也就永远走不到"延迟折叠"那条分支。所以这里要求它读文件 +
     * 写文件 + 多轮工具调用。
     */
    console.log("走真实 UI 发一条会产生多步过程的任务…");
    const sent = await sendMessage(
      page,
      "请依次做这几件事，每件都要真的执行：1) 列出当前目录的文件；2) 读 package.json 告诉我 name；3) 写 out/minvis-a.md 说明什么是幂等；4) 写 out/minvis-b.md 说明什么是不可变；5) 最后用一段话总结你做的这五件事。",
    );
    if (!sent) {
      c.ok("消息真的发出去了（输入框已清空）", false, "Enter 未被处理 —— 后续断言无意义");
      return;
    }
    c.ok("消息真的发出去了（输入框已清空）", true);

    /* 等过程块出现（最多 60 秒）。用 waitForSelector 避免 arg/options 错位。 */
    const appeared = await page.waitForSelector(
      ".turn-process",
      { timeout: 60_000, state: "attached" },
    ).then(() => true).catch(() => false);

    if (!appeared) {
      c.skip("过程块出现", "60s 内 DOM 里没有 .turn-process —— 这一轮可能没产生过程步骤");
      return;
    }
    c.ok("过程块出现了", true);

    /* ═══════════════ 等这一轮结束 —— 那才是需要量的那一刻 ═══════════════ */

    /**
     * ## 为什么不能"出现后立刻采样 3 秒"
     *
     * 第一版就是这么写的，结果拿到的全是"运行中"的样本：
     * 轮次还在跑时 `automaticOpen` 因为 `live=true` 本来就为 true，
     * 展开是**必须的**，跟 3 秒下限毫无关系 —— 采样证明不了任何事。
     *
     * 真正要量的时刻是：**这一轮刚刚结束**（live 变 false，
     * 且 steps > 4 让它本应收起）。从那一刻起它应该还保持展开 3 秒。
     */
    /**
     * ## 这里踩了一个 Playwright API 的坑
     *
     * 第一版写的是：
     *
     *     page.waitForFunction(fn, { timeout: 480_000 })
     *
     * 但 `waitForFunction(pageFunction, arg, options)` 的第二个参数是
     * **传给页面的 arg**，options 在第三位。于是超时设置被当成 arg 丢掉，
     * 实际用的是默认 30 秒 —— 脚本 61 秒就报"480s 内没完成"，
     * 时间根本对不上，一看就知道判据没生效。
     *
     * 改用 `waitForSelector`（签名是 `(selector, options)`），
     * 位置不会错。用选择器表达"这一轮已结束"：
     *   有 `.turn-process`，且**不带** `.running`。
     */
    console.log("等这一轮跑完…");
    const finished = await page.waitForSelector(
      ".turn-process:not(.running)",
      { timeout: 480_000, state: "attached" },
    ).then(() => true).catch(() => false);

    if (!finished) {
      c.skip("这一轮跑完", "480s 内没有进入「已完成」状态");
      return;
    }

    const atFinish = await readProcessState(page);
    c.ok("结束时过程块的步骤数 > 4（否则本来就不该折，验不到这条）",
      (atFinish?.steps ?? 0) > 4, `实际 ${atFinish?.steps} 步`);

    /* ── 在页面内量「结束 → 收起」的真实间隔 ── */

    /**
     * ## 为什么必须在页面内计时，不能用 Node 侧采样
     *
     * 第一版是 Node 每 200ms 轮询一次 DOM，结果只能得到
     * "第一次采到收起是在第 N 次采样" —— 精度只有 200ms，而且
     * **起点和代码里的 `since` 不是同一个时刻**（React effect 比
     * 我的采样起点早执行几百毫秒）。
     *
     * 实测拿到过 2684ms、也在修复前拿到过 3ms —— 前者看起来"差一点
     * 没到 3 秒"，其实真实延迟是够的，是两侧起点不同造成的错觉。
     * 用这种数字判断实现对不对，等于在测我自己的采样误差。
     *
     * 改成在页面里起一个 MutationObserver：它看到 `open` class 消失的
     * 那一刻直接记录 `performance.now()`，起点是这一轮第一次变成
     * 非 running 的时刻 —— **和代码里的 `since` 同一量级**。
     */
    /**
     * ## 前置断言：开测的那一刻它必须还是展开的
     *
     * 这一条是补上一个真实漏洞。
     *
     * 变异测试（把 `holdingOpen` 置为 false，等于延迟没生效）时的预期是
     * "3ms 就收起"，但实际报的是"**10 秒内没有收起**" —— 当时我以为是
     * 有什么没理解的分支。
     *
     * 查清了：`waitForSelector(".turn-process:not(.running)")` 返回时，
     * 变异版本**已经是收起状态**（它在同一帧里从 running+open 变成
     * idle+closed）。而我的 MutationObserver 是等"open 消失"——
     * 那个变化在我开始观察之前就已经发生完了，于是永远等不到，
     * 超时返回 null，被报成"没收起"。
     *
     * 一个"立即收起"的 bug，被测试报成了"永不收起"—— 方向完全反了。
     * 根因是我只记录了 `wasOpen` 却从没断言它。
     *
     * 加上这条之后，变异版本会在第一道门就红：
     * "开测时已收起 = 延迟无效"。
     */
    const measured = await page.evaluate(async () => {
      const el = document.querySelector(".turn-process");
      if (!el) return null;

      /**
       * 先记录"开测这一刻是否展开"。
       *
       * 变异版本（延迟未生效）在这里就是 false —— 它在转为 idle 的
       * 同一帧里已经收起了。这一步必须**先于** MutationObserver，
       * 否则那个"收起"变化永远观察不到（发生在观察之前）。
       */
      const wasOpen = el.classList.contains("open");
      const start = performance.now();

      /* 已经收起了就没必要等 —— 直接如实返回 0，由调用方判红。 */
      if (!wasOpen) return { wasOpen: false, elapsedMs: 0 };

      const closedAt = await new Promise((resolve) => {
        const obs = new MutationObserver(() => {
          if (!el.classList.contains("open")) {
            obs.disconnect();
            resolve(performance.now());
          }
        });
        obs.observe(el, { attributes: true, attributeFilter: ["class"] });
        /* 上限 10 秒 —— 远超 3 秒，测的只是"有没有延迟"，不是 CQ 调度。 */
        setTimeout(() => { obs.disconnect(); resolve(null); }, 10_000);
      });

      return { wasOpen, elapsedMs: closedAt === null ? null : Math.round(closedAt - start) };
    });

    /**
     * 第一道门：开测时它必须还展开着。
     *
     * 不通过就意味着"延迟根本没生效"（轮次结束瞬间就折了），
     * 后面那条时长断言不用再看了 —— 而且这样报出来的是
     * **"延迟无效"**，不再是误导性的"永不收起"。
     */
    if (measured && !measured.wasOpen) {
      c.ok("轮次结束后初始状态仍是展开（延迟已生效）", false,
        "转 idle 的瞬间就已经收起 —— 最短可见时长没有起作用");
      return;
    }
    c.ok("轮次结束后初始状态仍是展开（延迟已生效）", true);

    if (!measured || measured.elapsedMs === null) {
      c.ok("结束后过程块会收起", false, "10 秒内没有收起 —— 可能真的变成永不折叠了");
      return;
    }

    console.log(`  实测：结束后 ${measured.elapsedMs}ms 收起`);

    /**
     * 判据：≥ 2500ms。
     *
     * 为什么不是严格 3000：页面内 `start` 是在 `waitForSelector` 返回后
     * 才取的，而代码里的 `since` 在更早的 React effect 里 —— 两者相差
     * 一次调度 + 一次渲染（实测 200–400ms）。所以实测值天然比 3000 小
     * 一点是正常的。
     *
     * 但 2500 这个下界足以区分"延迟生效"和"没生效"：
     * 没生效时是 3ms 量级，差三个数量级，不存在误判。
     */
    c.ok(
      "★结束后仍保持展开约 3 秒（用户来得及看到「完成」那一刻）",
      measured.elapsedMs >= 2500,
      `${measured.elapsedMs}ms（下界 2500ms；未生效时会是 3ms 量级）`,
    );

  } finally {
    await close();
  }
});
