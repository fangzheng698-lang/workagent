/**
 * 任务卡浮层的真窗口门禁。
 *
 * 静态门禁只能证明 class 写对了。遮挡和挤占是布局结果：
 * 必须在真实 Electron 窗口里量「正在处理」的点击点、消息区高度、输入框位置。
 *
 * 不依赖模型真的发出 task_list。节点按 ChatPage 的 class 注入，
 * 量的是同一套 CSS 在 flex 列里的结果。注入错 class 会缺节点，门禁红。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `taskfloat-${Date.now()}`;
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForSelector(".composer textarea", { timeout: 30000 });
await page.setViewportSize({ width: 1280, height: 800 });
/* 首页没有 .conversation。发出一条才进入会话页，才能量挤占。 */
await page.fill(".composer textarea", "task-float probe");
await page.locator(".send-button").click();
await page.waitForSelector(".conversation-page .conversation", { timeout: 30000 });

/* 走渲染层真订阅。preload 只听 pi:event，页面里发自定义事件到不了。 */
const items = [
  { id: "t1", text: "定位正在处理被任务卡盖住的原因", status: "doing" },
  ...Array.from({ length: 7 }, (_, i) => ({
    id: `t${i + 2}`,
    text: `待办事项 ${i + 2}：核对布局是否把输入框顶上去`,
    status: "pending",
  })),
];
await app.evaluate(({ BrowserWindow }, payload) => {
  const win = BrowserWindow.getAllWindows()[0];
  win?.webContents.send("pi:event", payload);
}, { type: "task-list", items, revision: 1 });
await page.waitForSelector(".task-float", { timeout: 5000 }).catch(() => null);
const real = await page.evaluate(() => {
  const card = document.querySelector(".task-float");
  const bar = document.querySelector(".task-float-bar");
  const stream = document.querySelector(".streaming-line");
  return {
    card: !!card,
    open: card?.getAttribute("data-open"),
    bar: bar?.textContent ?? "",
    stream: !!stream,
  };
});
console.log("real", JSON.stringify(real));
check("真实 task-list 事件挂出卡片", real.card === true && real.open === "0", JSON.stringify(real));

if (real.card) {
  const before = await page.evaluate(() => document.querySelector(".conversation")?.getBoundingClientRect().height ?? 0);
  await page.locator(".task-float-bar").click();
  const opened = await page.evaluate(() => {
    const card = document.querySelector(".task-float");
    const ol = card?.querySelector("ol");
    return {
      open: card?.getAttribute("data-open"),
      items: ol?.querySelectorAll("li").length ?? 0,
      convH: document.querySelector(".conversation")?.getBoundingClientRect().height ?? 0,
    };
  });
  check("点击展开后列出 8 项", opened.open === "1" && opened.items === 8, JSON.stringify(opened));
  check("展开不改变消息区高度", Math.round(opened.convH) === Math.round(before), `before=${Math.round(before)} after=${Math.round(opened.convH)}`);

  const handleBox = await page.locator(".task-float-resize").boundingBox();
  const beforeH = await page.evaluate(() => {
    const ol = document.querySelector(".task-float ol");
    if (!ol) return 0;
    return { h: ol.getBoundingClientRect().height, max: ol.style.maxHeight, sh: ol.scrollHeight };
  });
  /* 合成 PointerEvent 没有 setPointerCapture，拖动手势必须走真实指针。 */
  if (handleBox) {
    await page.mouse.move(handleBox.x + 12, handleBox.y + 4);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + 12, handleBox.y - 48, { steps: 6 });
    await page.mouse.up();
  }
  const afterH = await page.evaluate(() => {
    const ol = document.querySelector(".task-float ol");
    if (!ol) return null;
    return { h: ol.getBoundingClientRect().height, max: ol.style.maxHeight };
  });
  const drag = { beforeH, afterH, handle: handleBox };
  const raised = Number(String(drag.afterH?.max ?? "").replace("px", ""));
  check("向上拖高上限", !!drag.handle && raised >= 250, JSON.stringify(drag));
  /* 第一次拖完把手已经上移，必须重读位置再往下拖。 */
  const handleAgain = await page.locator(".task-float-resize").boundingBox();
  if (handleAgain) {
    await page.mouse.move(handleAgain.x + 12, handleAgain.y + 4);
    await page.mouse.down();
    await page.mouse.move(handleAgain.x + 12, handleAgain.y + 90, { steps: 6 });
    await page.mouse.up();
  }
  const shrunk = await page.evaluate(() => {
    const ol = document.querySelector(".task-float ol");
    if (!ol) return null;
    return {
      h: Math.round(ol.getBoundingClientRect().height),
      max: ol.style.maxHeight,
      overflow: getComputedStyle(ol).overflowY,
    };
  });
  check(
    "向下拖会裁住列表",
    !!shrunk && shrunk.h < 211 && Number(shrunk.max.replace("px", "")) < raised && shrunk.overflow === "auto",
    JSON.stringify(shrunk),
  );
}

const m = await page.evaluate(() => {
  const pageEl = document.querySelector(".chat-page");
  const conv = document.querySelector(".conversation");
  const composer = document.querySelector(".composer-wrap");
  if (!pageEl || !conv || !composer) {
    return { error: `missing page=${!!pageEl} conv=${!!conv} composer=${!!composer}` };
  }

  for (let i = 0; i < 12; i++) {
    const row = document.createElement("div");
    row.className = "probe-msg";
    row.textContent = `probe-message-${i} `.repeat(8);
    row.style.cssText = "padding:10px 0;font-size:14px;line-height:1.6;";
    conv.appendChild(row);
  }

  const anchor = document.createElement("div");
  anchor.className = "dock-anchor";
  const stream = document.createElement("div");
  stream.className = "streaming-line";
  stream.textContent = "cortex正在处理…";
  anchor.appendChild(stream);

  const card = document.createElement("div");
  card.className = "task-float";
  card.setAttribute("aria-label", "任务进度");
  const ol = document.createElement("ol");
  ol.style.maxHeight = "220px";
  for (let i = 0; i < 8; i++) {
    const li = document.createElement("li");
    li.className = i === 0 ? "doing" : "pending";
    li.textContent = i === 0
      ? "定位 cortex 前端里「正在处理」被任务卡盖住的原因，并改成可收起"
      : `待办事项 ${i}：核对布局是否把输入框顶上去`;
    ol.appendChild(li);
  }
  const bar = document.createElement("button");
  bar.className = "task-float-bar";
  bar.textContent = "完成 0 / 8";
  card.appendChild(ol);
  card.appendChild(bar);
  anchor.appendChild(card);
  composer.parentElement.insertBefore(anchor, composer);

  const convBefore = conv.getBoundingClientRect().height;
  /* 对照：如果卡片回到文档流，消息区会被吃掉。这里只记录浮层结果。 */
  conv.scrollTop = conv.scrollHeight;

  const collapsed = card.cloneNode(true);
  collapsed.querySelector("ol")?.remove();
  card.replaceWith(collapsed);
  const collapsedRect = collapsed.getBoundingClientRect();
  const convCollapsed = conv.getBoundingClientRect().height;
  collapsed.replaceWith(card);

  /* 旧实现：卡片回到文档流，和输入框挤在同一列。 */
  const flow = card.cloneNode(true);
  flow.style.position = "static";
  flow.style.bottom = "auto";
  flow.style.width = "min(420px, 100%)";
  anchor.appendChild(flow);
  const convSqueezed = conv.getBoundingClientRect().height;
  flow.remove();

  const cardRect = card.getBoundingClientRect();
  const streamRect = stream.getBoundingClientRect();
  const convRect = conv.getBoundingClientRect();
  const composerRect = composer.getBoundingClientRect();
  const cs = getComputedStyle(card);
  const hit = document.elementFromPoint(streamRect.left + 24, streamRect.top + streamRect.height / 2);
  const overlap = Math.max(0, Math.min(cardRect.bottom, streamRect.bottom) - Math.max(cardRect.top, streamRect.top));
  const cardInFlow = cs.position !== "absolute" && cs.position !== "fixed";

  return {
    convH: Math.round(convRect.height),
    convBefore: Math.round(convBefore),
    cardH: Math.round(cardRect.height),
    cardBottom: Math.round(cardRect.bottom),
    streamTop: Math.round(streamRect.top),
    gap: Math.round(streamRect.top - cardRect.bottom),
    overlap: Math.round(overlap),
    composerTop: Math.round(composerRect.top),
    position: cs.position,
    cardInFlow,
    hit: hit ? `${hit.className || hit.tagName}` : "null",
    hitIsStream: !!hit && (hit === stream || hit.closest(".streaming-line") != null),
    cardCoversConv: cardRect.bottom > convRect.bottom + 1,
    collapsedH: Math.round(collapsedRect.height),
    convCollapsed: Math.round(convCollapsed),
    convSqueezed: Math.round(convSqueezed),
    squeeze: Math.round(convBefore - convSqueezed),
  };
});

console.log(JSON.stringify(m, null, 2));
console.log("");

check("探针节点齐全", !m.error, m.error || "");
if (!m.error) {
  check("卡片是浮层，不占文档流", m.position === "absolute" && m.cardInFlow === false, `position=${m.position}`);
  check("卡片下沿停在状态条上面", m.gap >= 4, `gap=${m.gap}px cardBottom=${m.cardBottom} streamTop=${m.streamTop}`);
  check("卡片与状态条无重叠", m.overlap === 0, `overlap=${m.overlap}px`);
  check("点击状态条命中的是它自己", m.hitIsStream === true, `hit=${m.hit}`);
  check("卡片不盖进输入框", m.cardBottom <= m.composerTop, `cardBottom=${m.cardBottom} composerTop=${m.composerTop}`);
  check("展开后消息区高度不被卡片吃掉", m.convH >= 280 && m.convH === m.convBefore, `convH=${m.convH}px cardH=${m.cardH}px`);
  check("收起后只剩一行", m.collapsedH > 0 && m.collapsedH <= 48, `collapsedH=${m.collapsedH}px`);
  check("收起也不吃消息区高度", m.convCollapsed === m.convH, `collapsed=${m.convCollapsed}px open=${m.convH}px`);
  check("若回到文档流，消息区会被吃掉一截", m.squeeze >= 120, `squeeze=${m.squeeze}px squeezedConv=${m.convSqueezed}px`);
}

await app.close();
if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n任务卡真窗口门禁通过");
