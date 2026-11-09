/**
 * 门禁：Markdown 表格不得被裁切，必须能横向滚。
 *
 * ## 守的真实缺陷
 *
 * 用户反馈「表格内容显示不全，也不能向左拖动，像被截断」。
 *
 * 根因不是"某处忘了写 overflow"，而是**整条祖先链都没有承接横向溢出**：
 *   `.conversation`  是纵向滚动容器，`overflow-x: hidden`（必须，防底部横条）
 *   `.md-body` 到 `.message-content`  全是 `overflow: visible`
 * 表格 `width: 100%` 只能把 width 压到父宽，压不住 min-content ——
 * 列一多（8 列中文列头 + 长单元格）就顶穿 `.md-body`，然后被
 * `.conversation` 的 `overflow-x: hidden` 直接裁掉，全程没有可滚动元素。
 *
 * ## 两层断言
 *
 * 1. **结构**：.md-body 下必须存在 .md-table-scroll 包裹层（react-markdown
 *    的 table 组件接管 + CSS 给 overflow-x: auto）。少了包裹层，overflow
 *    写在 table 上也不生效（table 的 overflow 由浏览器忽略）。
 * 2. **几何**（需要 dev server）：渲染一张宽表格，量出
 *    「表格右缘是否超出滚动容器」「滚动容器是否真的能 scrollLeft」。
 *    只做源码断言会漏掉"CSS 写了但不生效"这类问题。
 *
 * 几何部分在 `CORTEX_PROBE_URL` 未设置时自动跳过 —— 门禁可进 `npm run gate`
 * 而不强依赖浏览器。
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const css = read("src/styles.css");
const markdown = read("src/Markdown.tsx");

/** 去注释，避免注释里的 selector 字样骗过断言 */
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, "");
}
const cssCode = stripComments(css);

let pass = 0;
let fail = 0;
const fails = [];

async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    fails.push(name);
    console.log(`  ✗ ${name} —— ${e.message}`);
  }
}

console.log("Markdown 表格横向溢出（可滚动 / 不裁切）");

await check("react-markdown 的 table 组件被接管为 .md-table-scroll 包裹层", () => {
  assert.ok(
    /table:\s*\([^)]*\)\s*=>\s*\(\s*<div className="md-table-scroll">/.test(markdown) ||
      /className="md-table-scroll"/.test(markdown),
    "Markdown.tsx 未把 table 包进 .md-table-scroll",
  );
  return true;
});

await check(".md-table-scroll 自身承接横向溢出（overflow-x: auto）", () => {
  const m = cssCode.match(/\.md-body \.md-table-scroll\s*\{([\s\S]*?)\n\}/);
  assert.ok(m, "缺少 .md-body .md-table-scroll 规则");
  assert.ok(/overflow-x:\s*auto/.test(m[1]), "缺少 overflow-x: auto");
  assert.ok(/max-width:\s*100%/.test(m[1]), "缺少 max-width: 100%（否则包裹层会跟着表格一起溢出）");
  return true;
});

await check("表格按内容取宽、容器不足时才滚动", () => {
  const m = cssCode.match(/\.md-body \.md-table-scroll table\s*\{([\s\S]*?)\n\}/);
  assert.ok(m, "缺少 .md-body .md-table-scroll table 规则");
  assert.ok(/width:\s*max-content/.test(m[1]), "缺少 width: max-content（否则列被强行压缩）");
  assert.ok(/min-width:\s*100%/.test(m[1]), "缺少 min-width: 100%（短表格应铺满）");
  return true;
});

await check("祖先链上不再出现「只有 hidden 没有承接者」的组合", () => {
  /**
   * 这条防回退：如果将来有人把 .conversation 的 overflow-x 改回 auto，
   * 表格会靠整页横滚而不是表格自己滚，底部会挂一条游离横条 —— 那是
   * 之前明确否掉的形态（见 .chat-page 注释）。
   */
  const m = cssCode.match(/\.conversation-page \.conversation\s*\{([\s\S]*?)\n\}/);
  assert.ok(m, "未匹配到 .conversation-page .conversation");
  assert.ok(/overflow-x:\s*hidden/.test(m[1]), "对话纵向容器应保持 overflow-x: hidden");
  return true;
});

/* ── 几何断言（可选，需真实浏览器） ── */
const PROBE = process.env.CORTEX_PROBE_URL;
if (!PROBE) {
  console.log("  · 跳过几何断言（未设置 CORTEX_PROBE_URL）");
} else {
  const { chromium } = await import("playwright-core");
  /**
   * 样本必须**确定性溢出**。
   *
   * 第一版用 8 列真实业务文案，结果 763px 宽的阅读列刚好装得下 ——
   * 表格没溢出，`maxScrollLeft` 恒为 0，"能否横滚"的断言在修复前后都
   * 会失败/通过得莫名其妙（假阴性）。这里改用足够宽的内容（12 列 +
   * 不可断的中文长串），保证在 832px 阅读列下必然溢出。
   */
  const HEAD = Array.from({ length: 12 }, (_, i) => `列标题第${i + 1}项说明`);
  const ROWS = Array.from({ length: 3 }, (_, r) =>
    HEAD.map((_, i) => `单元格内容第${i + 1}列第${r + 1}行的较长描述`),
  );

  const browser = await chromium.launch({
    executablePath: process.env.CORTEX_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(PROBE, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);

  const geo = await page.evaluate(({ HEAD, ROWS }) => {
    const host = document.querySelector(".chat-page");
    if (!host) return { error: "no .chat-page" };
    host.classList.add("conversation-page");
    const conv = document.createElement("div");
    conv.className = "conversation";
    host.appendChild(conv);

    const content = document.createElement("div");
    content.className = "message-content plain";
    const md = document.createElement("div");
    md.className = "md-body";

    const scroller = document.createElement("div");
    scroller.className = "md-table-scroll";
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    for (const h of HEAD) {
      const th = document.createElement("th");
      th.textContent = h;
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    for (const r of ROWS) {
      const tr = document.createElement("tr");
      for (const c of r) {
        const td = document.createElement("td");
        td.textContent = c;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroller.appendChild(table);
    md.appendChild(scroller);
    content.appendChild(md);
    const msg = document.createElement("div");
    msg.className = "message assistant";
    msg.appendChild(content);
    conv.appendChild(msg);

    document.documentElement.style.setProperty("--cb-chat-max-content-width", "832px");

    const convRect = conv.getBoundingClientRect();
    const scrRect = scroller.getBoundingClientRect();
    const tblRect = table.getBoundingClientRect();
    const canScroll = (() => {
      const before = scroller.scrollLeft;
      scroller.scrollLeft = 9999;
      const reached = scroller.scrollLeft;
      scroller.scrollLeft = before;
      return reached;
    })();
    return {
      convW: Math.round(convRect.width),
      scrollerW: Math.round(scrRect.width),
      tableW: Math.round(tblRect.width),
      tableOverflowsScroller: Math.round(tblRect.width - scrRect.width),
      scrollerOverflowsConversation: Math.round(scrRect.right - convRect.right),
      scrollerOverflowX: getComputedStyle(scroller).overflowX,
      maxScrollLeft: canScroll,
    };
  }, { HEAD, ROWS });

  await browser.close();

  await check("几何：滚动层不超出对话容器（溢出被自己接住）", () => {
    assert.ok(!geo.error, geo.error);
    assert.ok(geo.scrollerOverflowsConversation <= 1, `滚动层右侧越界 ${geo.scrollerOverflowsConversation}px`);
    assert.strictEqual(geo.scrollerOverflowX, "auto", `overflow-x=${geo.scrollerOverflowX}`);
    return true;
  });

  await check("几何：宽表格真的能横向滚（用户可拖到左端）", () => {
    assert.ok(geo.tableOverflowsScroller > 0, "样本表格未触发溢出，断言无效");
    assert.ok(geo.maxScrollLeft > 0, `scrollLeft 停在 ${geo.maxScrollLeft}，表格无法横滚`);
    return true;
  });

  console.log(`   几何：容器 ${geo.convW}px / 滚动层 ${geo.scrollerW}px / 表格 ${geo.tableW}px / 可滚 ${geo.maxScrollLeft}px`);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log("失败项：" + fails.join("、"));
  process.exit(1);
}
console.log("表格横向溢出行为符合预期");
