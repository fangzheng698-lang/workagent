/**
 * 模式统一 + 结果回传的**真实链路**验证。
 *
 * ## 要证明的核心命题
 *
 * 改造前：agents 模式跑完只 `notify()` 一条提示，`return` 结束 ——
 * 主会话的模型**完全不知道协作发生过**。这是"孤立入口"的症状：
 * 结果只进 UI，不进模型上下文，不能追问、切走即丢。
 *
 * 这条验证要看到的事实是：协作结束后，**会话里真的多了一轮对话**，
 * 且那一轮的内容包含协作结果（拓扑、完成数、产物路径）。
 *
 * ## 为什么不能只断言"rt.send 被调用过"
 *
 * 那只能证明代码路径走到了，不能证明模型收到了可用的东西。
 * 所以这里读**真实的会话消息**（snapshot 里的对话块），检查：
 *   1. 用户消息之后出现了新的 assistant 回复（说明真的跑了一轮）
 *   2. 注入的约束块内容里含拓扑与完成数
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { _electron as electron } from "playwright";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const baseEnv = { ...process.env };
delete baseEnv.ELECTRON_RUN_AS_NODE;
const run = `mb-${Date.now()}`;
const wsHost = path.join(os.tmpdir(), `cortex-${run}-ws`);

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...baseEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: wsHost,
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

let ready = false;
{
  const dl = Date.now() + 75_000;
  while (Date.now() < dl) {
    ready = await page.evaluate(async () => {
      const s = await window.cerebro?.snapshot?.().catch(() => null);
      /* workspace 说明目录建好，runtimeReady 说明模型真的能跑 —— 两个都要。 */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 未就绪 —— 跳过（不假红）");
  await app.close();
  process.exit(0);
}

const ws = await page.evaluate(async () =>
  (await window.cerebro?.snapshot?.().catch(() => null))?.workspace ?? "");
console.log(`会话工作区：${ws}\n`);

/* ═══════════ ① agents 结果必须进入会话上下文 ═══════════ */

/**
 * ## 这里为什么不直接调 `window.cerebro.multiAgent`
 *
 * 第一版就是那么写的，结果**什么都没验到**：它只跑了后端协作，
 * 而"把结果交回会话"这件事发生在前端 `send()` 里。绕过后端能返回
 * `2/2 成功`，会话里却一条记录都没有 —— 恰恰放过了要验的那个缺口。
 *
 * 所以必须走真实 UI：切到 agents 模式 → 在输入框里打字 → 点发送。
 * 只有这条路会经过 `buildModeBlock` 与 `rt.send`。
 */
console.log("【1】走真实 UI：agents 模式发一条，看结果是否进入会话");
{
  /**
   * 真实交互链路（从 PlusMenu 源码确认的顺序）：
   *   点输入区的「+」→ 面板内「工作模式」→「多 Agent」
   *   → 自动跳到拓扑页（选「主管调度」或直接返回走自动）
   *
   * 早期版本直接找含"多 Agent"的 button —— 找不到，因为该文案在
   * PlusMenu 的子面板里，未展开时根本不在 DOM 中。这也是"未验证"而不是
   * "通过"的原因：宁可报未验证，也不要绕过 UI 直接调 API 假装验过。
   */
  const openPlus = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")];
    /* 加号按钮：可访问名通常是「+」或含「更多」。 */
    const plus = btns.find((b) => {
      const t = (b.textContent ?? "").trim();
      const label = b.getAttribute("aria-label") ?? "";
      return t === "+" || /更多|添加/.test(label) || b.classList.contains("plus-btn");
    });
    if (plus) { plus.click(); return true; }
    return false;
  }).catch(() => false);

  if (!openPlus) {
    console.log("   ⚠️  未能打开「+」菜单 —— 该场景**未验证**（不假绿）");
    fails += 1;
  } else {
    await page.waitForTimeout(500);

    /* 进「模式」子面板（根面板里这一行的标题是「模式」，不是「工作模式」——
       子面板的 SubHead 才写「工作模式」。这里按根面板文案找）。 */
    const openModes = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("button")];
      const t = btns.find((b) => {
        const bold = b.querySelector("b");
        return bold?.textContent?.trim() === "模式";
      });
      if (t) { t.click(); return true; }
      return false;
    }).catch(() => false);

    if (!openModes) {
      console.log("   ⚠️  未找到「模式」入口 —— 该场景**未验证**");
      fails += 1;
    } else {
      await page.waitForTimeout(400);

      /* 选「多 Agent」（会同时跳到拓扑页）。文案在 <b> 里。 */
      const picked = await page.evaluate(() => {
        const btns = [...document.querySelectorAll("button")];
        const t = btns.find((b) => {
          const bold = b.querySelector("b")?.textContent?.trim() ?? "";
          return /^多\s*Agent$/i.test(bold) || /^多\s*Agent/.test(bold);
        });
        if (t) { t.click(); return true; }
        return false;
      }).catch(() => false);

      if (!picked) {
        console.log("   ⚠️  未找到「多 Agent」选项 —— 该场景**未验证**");
        fails += 1;
      } else {
        await page.waitForTimeout(500);
        /* 拓扑页：选「主管调度」。找不到就 Esc 关掉走自动。 */
        const pickTopo = await page.evaluate(() => {
          const btns = [...document.querySelectorAll("button")];
          const t = btns.find((b) => /主管调度/.test(b.textContent ?? ""));
          if (t) { t.click(); return true; }
          return false;
        }).catch(() => false);
        if (!pickTopo) await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(400);

    /* 填入目标并发送。 */
    const typed = await page.evaluate(() => {
      const ta = document.querySelector("textarea");
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, "value",
      )?.set;
      setter?.call(ta, "分别生成 out/a.md 说明幂等、out/b.md 说明不可变，各至少一段，必须真实落盘。");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }).catch(() => false);

    if (!typed) {
      console.log("   ⚠️  未找到输入框 —— 该场景**未验证**（不假绿）");
      fails += 1;
    } else {
      await page.waitForTimeout(400);
      /* 回车发送（Cortex 的发送键）。 */
      await page.keyboard.press("Enter");

      /* 等协作跑完：轮询会话文件是否出现「执行形态」。 */
      const deadline = Date.now() + 420_000;
      let sessionText = "";
      let sawBlock = false;
      while (Date.now() < deadline) {
        const info = await page.evaluate(async () =>
          (await window.cerebro?.snapshot?.().catch(() => null))?.session ?? null);
        if (info?.file && fs.existsSync(info.file)) {
          sessionText = fs.readFileSync(info.file, "utf8");
          if (/执行形态/.test(sessionText)) { sawBlock = true; break; }
        }
        await page.waitForTimeout(3000);
      }

      check(
        "会话文件里出现了「执行形态」约束块",
        sawBlock,
        sawBlock
          ? `${Math.round(sessionText.length / 1024)}KB`
          : "未出现 —— 说明结果仍未回到模型上下文",
      );
      if (sawBlock) {
        check("约束块带拓扑或完成数", /supervisor|个子任务成功|完成情况/.test(sessionText));
        check("约束块带产物路径", /out\/[ab]\.md/.test(sessionText));
      }

      /* 产物落盘（磁盘证据） */
      const outDir = path.join(ws, "out");
      const files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
      check("产物真实落盘", files.length > 0, files.join(", ") || "空");
    }
      }
    }
  }
}


/* ═══════════ ② 拦截路径：single 必须明确告知 ═══════════ */

console.log("\n【2】被拦回单干时，会话里必须说明「不是协作」");
{
  const r = await page.evaluate(async () =>
    await window.cerebro.multiAgent({
      goal: "帮我看看这个变量为什么是 undefined",
      budgetMs: 60_000,
    }).catch((e) => ({ error: String(e).slice(0, 200) })));

  check("判为 single", r?.shape?.kind === "single", `实际 ${r?.shape?.kind}`);
  check("零 worker", (r?.messageCount ?? 0) === 0);
  check("带回禁止虚构协作的理由", /单智能体|普通对话/.test(r?.error ?? ""),
    (r?.error ?? "").slice(0, 60));
}

console.log("");
console.log(fails === 0 ? "✅ 模式统一与结果回传验证通过" : `❌ ${fails} 项失败`);
await app.close();
process.exit(fails === 0 ? 0 : 1);
