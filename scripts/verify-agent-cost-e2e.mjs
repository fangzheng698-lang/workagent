/**
 * token 计量**真实上屏**验证。
 *
 * ## 要证明的命题
 *
 * `details[].usage.totalTokens` 在该有数字（实测 40834/41337），但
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
const run = `cost-${Date.now()}`;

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
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${run}-ws`),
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
      return Boolean(s?.workspace);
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

/* ── 走真实 UI：+ → 模式 → 多 Agent → 拓扑 → 输入 → 回车 ── */
const clickByBold = (text) => page.evaluate((t) => {
  const btns = [...document.querySelectorAll("button")];
  const b = btns.find((x) => x.querySelector("b")?.textContent?.trim() === t);
  if (b) { b.click(); return true; }
  return false;
}, text);

const opened = await page.evaluate(() => {
  const btns = [...document.querySelectorAll("button")];
  const plus = btns.find((b) => {
    const t = (b.textContent ?? "").trim();
    const label = b.getAttribute("aria-label") ?? "";
    return t === "+" || /更多|添加/.test(label) || b.classList.contains("plus-btn");
  });
  if (plus) { plus.click(); return true; }
  return false;
}).catch(() => false);

let flowOk = false;
if (opened) {
  await page.waitForTimeout(500);
  const modes = await clickByBold("模式");
  if (modes) {
    await page.waitForTimeout(400);
    const agents = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("button")];
      const b = btns.find((x) => /^多\s*Agent/.test(x.querySelector("b")?.textContent ?? ""));
      if (b) { b.click(); return true; }
      return false;
    }).catch(() => false);
    if (agents) {
      await page.waitForTimeout(500);
      const topo = await page.evaluate(() => {
        const btns = [...document.querySelectorAll("button")];
        const b = btns.find((x) => /主管调度/.test(x.textContent ?? ""));
        if (b) { b.click(); return true; }
        return false;
      }).catch(() => false);
      if (!topo) await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(400);
      flowOk = true;
    }
  }
}

if (!flowOk) {
  console.log("⚠️  未能走通模式切换 UI —— 该场景**未验证**（不假绿）");
  fails += 1;
} else {
  const typed = await page.evaluate(() => {
    const ta = document.querySelector("textarea");
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(ta, "分别生成 out/k1.md 说明缓存一致性、out/k2.md 说明分布式锁，各至少一段，必须真实落盘。");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }).catch(() => false);

  if (!typed) {
    console.log("⚠️  未找到输入框 —— 该场景**未验证**");
    fails += 1;
  } else {
    await page.waitForTimeout(300);

    /**
     * 发送：**必须确认真的发出去了**。
     *
     * 上一版直接 `page.keyboard.press("Enter")`，结果什么都没发生 ——
     * 因为多 Agent 菜单项点完后焦点不在 textarea 上（焦点还在按钮），
     * 全局回车监听也不一定绑定在 window 上。7 分钟后我看到的是
     * "产物为空 / 徽标未出现"，全都指向同一件事：消息压根没发。
     *
     * 现在先显式聚焦 textarea 再回车，并在之后校验"输入框已清空"
     * 作为"确实发送了"的判据 —— 不清空说明 Enter 没被处理。
     */
    const focused = await page.evaluate(() => {
      const ta = document.querySelector("textarea");
      if (!ta) return false;
      ta.focus();
      return document.activeElement === ta;
    }).catch(() => false);

    if (!focused) {
      console.log("⚠️  输入框无法聚焦 —— 该场景**未验证**");
      fails += 1;
    } else {
      await page.keyboard.press("Enter");
      await page.waitForTimeout(2500);

      /* 判据：发送后输入框应被清空。没清空说明 Enter 没被处理。 */
      const cleared = await page.evaluate(() =>
        (document.querySelector("textarea")?.value ?? "") === "").catch(() => false);
      check("消息真的发出去了（输入框已清空）", cleared,
        cleared ? "" : "输入框仍有内容 —— Enter 未被处理，后续断言都无意义");

      /* 等成本徽标出现（协作跑完才会回填）。 */
      const deadline = Date.now() + 420_000;
      let costText = "";
      while (Date.now() < deadline) {
        costText = await page.evaluate(() =>
          document.querySelector(".agent-run-cost")?.textContent?.trim() ?? "").catch(() => "");
        if (costText) break;
        await page.waitForTimeout(3000);
      }

      check("DOM 里出现了成本徽标", costText.length > 0,
        costText || "未出现 —— 用量仍未上屏");
      check(
        "徽标里是真实 token 数（不是 0、不是 —）",
        /[1-9]/.test(costText) && !/^—/.test(costText),
        costText,
      );
      check("徽标带成本倍数口径", /×|x/i.test(costText), costText);

      /* 产物落盘（磁盘证据） */
      const outDir = path.join(ws, "out");
      const files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
      check("产物真实落盘", files.length > 0, files.join(", ") || "空");
    }
  }
}

console.log("");
console.log(fails === 0 ? "✅ token 计量上屏验证通过" : `❌ ${fails} 项失败`);
await app.close();
process.exit(fails === 0 ? 0 : 1);
