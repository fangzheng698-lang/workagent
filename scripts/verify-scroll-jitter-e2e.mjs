/**
 * 流式上翻抖动门禁。
 *
 * 纯函数只能证明“不该贴底”。它证明不了视口是否来回跳。
 * 这里启动真实窗口，滚离底部后让底部连续增高，记录正在看的元素是否跳动。
 */
import { launchApp } from "./e2e-harness.mjs";

const { page, close } = await launchApp({ tag: "scroll-jitter" });
let failed = false;

try {
  await page.waitForFunction(() => window.cerebro?.prompt, undefined, { timeout: 30_000 });
  const promptResult = await page.evaluate(async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `history ${i} `.repeat(12)).join("\n");
    return window.cerebro.prompt(lines);
  });
  if (!promptResult?.ok) throw new Error(`无法生成对话：${promptResult?.error ?? "未知错误"}`);
  await page.waitForSelector(".conversation-page .conversation > *", { timeout: 30_000 });
  const result = await page.evaluate(async () => {
    const scroller = document.querySelector(".conversation-page .conversation");
    const conv = scroller;
    if (!scroller) return { ok: false, reason: "找不到对话滚动容器" };
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const probe = () => conv.querySelector(":scope > *");
    const filler = document.createElement("div");
    filler.setAttribute("data-scroll-filler", "1");
    filler.style.height = `${scroller.clientHeight + 900}px`;
    conv.prepend(filler);
    if (scroller.scrollHeight <= scroller.clientHeight + 40) {
      return { ok: false, reason: "内容不足一屏，无法验证上翻" };
    }
    scroller.scrollTop = scroller.scrollHeight;
    window.__scrollBottom = scroller.scrollTop;
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -240, bubbles: true, cancelable: true }));
    const away = Math.max(0, scroller.scrollTop - 360);
    scroller.scrollTop = away;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    window.__scrollAway = scroller.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 700));
    if (Math.abs(scroller.scrollTop - window.__scrollAway) > 2) {
      return { ok: false, reason: `上翻后被拉回 away=${window.__scrollAway} now=${scroller.scrollTop}` };
    }
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    let writes = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get() { return desc.get.call(this); },
      set(value) {
        writes += 1;
        desc.set.call(this, value);
      },
    });
    const beforeWrites = writes;
    const start = probe().getBoundingClientRect().top;
    const target = conv.lastElementChild;
    const jumps = [];
    for (let i = 0; i < 12; i += 1) {
      target.append(`\nstreamed line ${i} `.repeat(8));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const current = probe();
      if (!current?.isConnected) return { ok: false, reason: "观察节点被 React 替换，测试无效" };
      jumps.push(Math.round(current.getBoundingClientRect().top - start));
    }
    const steps = jumps.slice(1).map((value, index) => value - jumps[index]);
    return {
      ok: true,
      anchor: getComputedStyle(scroller).overflowAnchor,
      maxStep: Math.max(...steps.map((value) => Math.abs(value))),
      writes: writes - beforeWrites,
      net: jumps.at(-1),
    };
  });
  if (!result.ok) throw new Error(result.reason);
  if (result.anchor !== "none") throw new Error(`滚动锚定未关闭：${result.anchor}`);
  console.log(`scroll writes=${result.writes}`);
  if (result.writes > 0) throw new Error(`上翻后程序仍改了 ${result.writes} 次滚动位置`);
  if (result.maxStep > 1) throw new Error(`视口发生跳动：${result.maxStep}px`);
  if (Math.abs(result.net) > 1) throw new Error(`阅读位置被移动：${result.net}px`);
  console.log(`✅ 上翻后底部连续增高，视口不动 anchor=${result.anchor}`);
} catch (error) {
  failed = true;
  console.log(`❌ ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await close();
}

process.exit(failed ? 1 : 0);
