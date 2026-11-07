/**
 * 滚动条自动隐藏：不滚看不见，滚一下浮出来，停手 1 秒淡出。
 *
 * ## 用户报的现象（2026-11-05）
 *
 * 「把 cortex 缩小界面后，这两条会一直显示，很不美观」——
 * 一个是窗口右侧的竖滚动条，一个是聊天区底部的横滚动条。
 *
 * ## 根因（不只是"没淡出"）
 *
 * 1. 全局有 `::-webkit-scrollbar { width: 7px }`，而 Chromium 一旦
 *    自定义 webkit 滚动条，就会从叠层式退化成经典式 —— **常驻占位、
 *    永不淡出**。窗口窄到 1100 就吃满 11~15px 内容宽度。
 * 2. `.chat-page` 用的是 `overflow: auto`（横竖都开）。窄窗下输入区
 *    右侧 .composer-right / .send-button 是 flex-shrink:0，挤不下
 *    把内容撑宽 13px —— 底部于是常挂一条横向滚动条。
 *
 * ## 修法
 *
 * · `.chat-page` 改 `overflow-y:auto / overflow-x:hidden`（对话流
 *   本来就是纵向的，横滚没有使用价值）。
 * · 原生滚动条统一 `scrollbar-width:none` 收起（实测此环境
 *   `::-webkit-scrollbar{width:0}` 无效，只有这个能真归零），
 *   由 scrollbar-auto-hide.ts 画一条浮层指示器。
 *
 * ## 为什么断言要看 offsetWidth-clientWidth
 *
 * 那是"滚动条占掉多少内容宽度"的直接度量。原生滚动条只要存在就
 * 会占位，浮层方案必须恒为 0。比"截图里看不出滚动条"可靠得多 ——
 * 浅色细滚动条在截图里本来就难分辨。
 */
import { launchApp, runE2E } from "./e2e-harness.mjs";

await runE2E("滚动条自动隐藏", async (c) => {
  const { page, close, ready } = await launchApp({ tag: "sb-autohide" });
  try {
    if (!ready) { c.skip("应用就绪", "运行时未就绪"); return; }

    for (const [w, h] of [[1440, 900], [1100, 760], [900, 680], [820, 620]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(500);

      /* ① 静止：原生滚动条不能占任何布局宽度 */
      const idle = await page.evaluate(() => {
        const el = document.querySelector(".chat-page");
        if (!el) return null;
        return {
          sbW: el.offsetWidth - el.clientWidth,
          sbH: el.offsetHeight - el.clientHeight,
          thumbs: document.querySelectorAll(".sb-thumb.visible").length,
        };
      });
      if (!idle) { c.skip(`${w}x${h} 聊天区`, "没有 .chat-page"); continue; }

      c.ok(
        `${w}x${h} 静止时滚动条不占位`,
        idle.sbW === 0 && idle.sbH === 0,
        `竖=${idle.sbW}px 横=${idle.sbH}px`,
      );
      c.ok(`${w}x${h} 静止时没有浮条`, idle.thumbs === 0, `浮条=${idle.thumbs}`);

      /* ② 滚动中：浮条出现且有不透明度 */
      await page.mouse.move(Math.round(w / 2), Math.round(h / 2));
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(200);

      const during = await page.evaluate(() => {
        const t = document.querySelector(".sb-thumb.visible");
        if (!t) return { count: 0 };
        const cs = getComputedStyle(t);
        const b = t.getBoundingClientRect();
        return {
          count: document.querySelectorAll(".sb-thumb.visible").length,
          opacity: Number.parseFloat(cs.opacity),
          w: Math.round(b.width),
          h: Math.round(b.height),
        };
      });

      /*
       * 只有在真的能滚的尺寸下才要求浮条出现；1440 宽时聊天区
       * 没有溢出，本来就不该有浮条（有反而是 bug）。
       */
      const canScroll = await page.evaluate(() => {
        const el = document.querySelector(".chat-page");
        return el ? el.scrollHeight > el.clientHeight + 1 : false;
      });
      if (canScroll) {
        c.ok(`${w}x${h} 滚动时浮出指示条`, during.count > 0, `浮条=${during.count}`);
        c.ok(
          `${w}x${h} 浮条是细长条`,
          (during.w === 6 && during.h > 24) || (during.h === 6 && during.w > 24),
          `${during.w}x${during.h}`,
        );
        c.ok(
          `${w}x${h} 浮条已淡入`,
          Number.isFinite(during.opacity) && during.opacity > 0.1,
          `opacity=${during.opacity}`,
        );
      } else {
        c.ok(`${w}x${h} 内容不溢出时不画浮条`, during.count === 0, `浮条=${during.count}`);
      }

      /* ③ 停手 1 秒后必须淡出 */
      await page.waitForTimeout(1400);
      const after = await page.evaluate(() => ({
        visible: document.querySelectorAll(".sb-thumb.visible").length,
        opacity: (() => {
          const t = document.querySelector(".sb-thumb");
          return t ? Number.parseFloat(getComputedStyle(t).opacity) : 0;
        })(),
      }));
      c.ok(`${w}x${h} 停手 1 秒后浮条淡出`, after.visible === 0, `可见=${after.visible}`);
      c.ok(`${w}x${h} 淡出后完全透明`, after.opacity === 0, `opacity=${after.opacity}`);
    }

    /* ④ 横向滚动条必须彻底消失（overflow-x:hidden） */
    await page.setViewportSize({ width: 820, height: 620 });
    await page.waitForTimeout(500);
    const horiz = await page.evaluate(() => {
      const el = document.querySelector(".chat-page");
      if (!el) return null;
      return {
        overflowX: getComputedStyle(el).overflowX,
        overflowY: getComputedStyle(el).overflowY,
        sbH: el.offsetHeight - el.clientHeight,
      };
    });
    c.ok(
      "窄窗下聊天区不产生横向滚动条",
      Boolean(horiz) && horiz.overflowX === "hidden" && horiz.sbH === 0,
      JSON.stringify(horiz),
    );

    /*
     * ⑤ 思考正文只纵向滚。
     * 只写 overflow-y:auto 时规范会把 overflow-x 算成 auto，长路径会让
     * scrollWidth 多 1px，自定义横条就在底边闪一下再淡出。
     */
    const thinking = await page.evaluate(() => {
      const el = document.createElement("pre");
      el.className = "process-body";
      el.textContent = "internal/plugins/very-long-identifier-that-must-wrap " + "x".repeat(240);
      el.style.width = "280px";
      document.body.appendChild(el);
      const cs = getComputedStyle(el);
      const out = {
        overflowX: cs.overflowX,
        overflowY: cs.overflowY,
        wider: el.scrollWidth > el.clientWidth + 1,
      };
      el.scrollTop = 4;
      el.dispatchEvent(new Event("scroll", { bubbles: true }));
      return out;
    });
    c.ok(
      "思考正文横向裁切、只纵向滚动",
      thinking.overflowX === "hidden" && thinking.overflowY === "auto" && thinking.wider === false,
      JSON.stringify(thinking),
    );
    const hBar = await page.evaluate(() =>
      [...document.querySelectorAll(".sb-thumb")].some((t) => t.classList.contains("horizontal") && t.classList.contains("visible")),
    );
    c.ok("思考正文的纵向滚动不画出横向浮条", hBar === false, `横条=${hBar}`);
  } finally {
    await close();
  }
});
