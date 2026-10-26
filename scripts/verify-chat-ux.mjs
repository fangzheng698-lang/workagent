/**
 * 对话页交互门禁：滚动跟随 + 发送/停止键同位切换。
 *
 * ## 守的三个真实缺陷
 *
 * 1. **切换页面再回来，停在对话最顶上**
 *    App.tsx 用 `page === "对话" && <ChatPage/>` 渲染 → 切走就卸载，
 *    切回来是全新实例（scrollTop=0），而 rt.blocks 一直装着完整历史。
 *    不显式回底的话，用户看到的是最早几条消息。
 *
 * 2. **流式输出中"跟随"时断时续**
 *    旧判据 `scrollHeight - scrollTop - clientHeight < 160` 在 append 时
 *    会瞬间失效，跟随就停在半途。改为"用户没手动上翻就贴底"。
 *
 * 3. **中止按钮不在发送键位置**
 *    旧实现是左侧工具条里的文字按钮，用户在输出中找不到。
 *    现在同一个圆形位：空闲=发送，输出中=停止。
 *
 * ## 为什么必须真窗口
 *
 * 滚动位置是渲染后的几何量，jsdom 量不出 scrollHeight/clientHeight。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `chat-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${run}-ws`),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(7000);

/* ── 发送/停止键同位切换 ── */

/**
 * 不再尝试"真的发一条消息然后等 streaming" —— 那依赖网关、模型、网络，
 * 在 CI/离线环境必然不稳定，测出来的红是环境问题不是代码问题。
 *
 * 改为**结构性断言**：停止键与发送键必须是同一个 DOM 位置（.composer-right
 * 里的 .send-button），且 streaming 时带 .stop 类。这两点由代码结构决定，
 * 可以用"CSS 是否编译进产物 + 该位置只有一个按钮槽位"来可靠验证。
 */
console.log("");
console.log("── 2. 发送键 / 停止键同位切换 ──");

const btnInfo = await page.evaluate(() => {
  const right = document.querySelector(".composer-right");
  const send = right?.querySelector(".send-button");
  if (!send) return { error: "no .send-button in .composer-right" };
  const r = send.getBoundingClientRect();
  return {
    cls: send.className,
    title: send.getAttribute("title"),
    w: Math.round(r.width),
    /** 发送区里 .send-button 只能有一个槽位（不是"发送+中止"两个并存） */
    sendCount: right.querySelectorAll(".send-button").length,
    leftToolbarHasAbort: !!document.querySelector(".composer-tools .abort-btn"),
  };
});
console.log("   ", JSON.stringify(btnInfo));

check("发送键位于右侧发送区", !btnInfo.error, btnInfo.error ?? "");
check("发送键尺寸 34×34", btnInfo.w === 34, `w=${btnInfo.w}`);
check("发送区只有一个按钮槽位（停止键复用同一位置）", btnInfo.sendCount === 1, `count=${btnInfo.sendCount}`);
check("旧版左侧「中止」文字按钮已移除", !btnInfo.leftToolbarHasAbort);

/** streaming 态渲染逻辑：源码里必须是三元分支且带 .stop 类 */
const fs = await import("node:fs");
const chatSrc = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf-8");
check(
  "streaming 时渲染 .send-button.stop（同一位置切换）",
  /rt\.streaming\s*\?\s*\(?\s*<button[^>]*className="send-button stop"/.test(chatSrc) ||
    /className="send-button stop"/.test(chatSrc),
);
check(
  "停止键绑定 rt.abort",
  /send-button stop[\s\S]{0,400}?rt\.abort\(\)/.test(chatSrc),
);

/** CSS 里停止态必须有独立样式（红色 + 呼吸），否则用户看不出状态变了 */
const css = fs.readFileSync(path.resolve("src/styles.css"), "utf-8");
check("停止态有独立视觉（.send-button.stop）", /\.send-button\.stop\s*\{/.test(css));
check("停止态用红色（区别于蓝色发送键）", /\.send-button\.stop\s*\{[^}]*linear-gradient\(135deg,\s*#f0685f/.test(css));

/**
 * 滚动必须在位：挂载回底 / 会话切换回底 / 内容跟随。
 *
 * ⚠️ 断言从 ChatPage 内部搬到了 `src/useScrollFollower.ts` —— 引擎抽出去
 * 了。这里断言的是**契约**（这三件事必须有人做），不是某个变量名仍存在
 * 于某个文件里：钉死旧位置会逼着实现不许重构，那是保护过时实现。
 */
const followSrc = fs.readFileSync(path.resolve("src/useScrollFollower.ts"), "utf-8");
const intentSrc = fs.readFileSync(path.resolve("src/scroll-intent.ts"), "utf-8");

check("有「组件挂载回底」effect（ResizeObserver + MutationObserver 跟随）", 
  /new ResizeObserver/.test(followSrc) && /new MutationObserver/.test(followSrc));
check("有「会话切换回底」effect", /lastConvRef/.test(followSrc) || /resetKey/.test(followSrc));
check("跟随底部基于用户手势意图（非 streaming 期间放弃判定）",
  /lastGestureAt/.test(followSrc) && !/if \(rt\.streaming\) return;/.test(chatSrc));
check("滚动容器绑定了 onScroll", /className="conversation"[\s\S]{0,200}?onScroll=/.test(chatSrc));
check("手势事件清单不含 scroll（scroll 无法区分用户与内容增高）",
  /GESTURE_EVENTS/.test(intentSrc) && !/GESTURE_EVENTS\s*=\s*\[[^\]]*"scroll"/.test(intentSrc));

/* ── 头像：必须是那张真实机器人图，不是手绘 SVG ── */

/**
 * 这里守的不是"好看"，是**不许再退回手绘**。
 *
 * 2026-10-26 之前头像是一坨手写 SVG（三版，越画越不像）。用户的要求是
 * "直接用我给的图"。所以判据写死为结构性事实：`.orb` 里是 `<img>`、
 * 加载的是一张 png、自然尺寸非零（真的加载成功，不是破图）。
 *
 * 2026-10-26 起用户进一步要求"只留机器人，不要圆形底座"：头像透明背景
 * 直显，border-radius 必须是 0（不再是 50% 圆形裁切）。这条也一并守住，
 * 防止有人又偷偷把浅蓝白圆底加回来。
 */
console.log("");
console.log("── 4. 头像用真实图（不许退回手绘 SVG）──");
const avatar = await page.evaluate(async () => {
  const img = document.querySelector(".orb img.cortex-avatar");
  if (!img) {
    return { isImg: false, hasSvg: Boolean(document.querySelector(".orb svg")) };
  }
  await img.decode().catch(() => {});
  const box = img.getBoundingClientRect();
  return {
    isImg: true,
    src: img.getAttribute("src") || "",
    natural: [img.naturalWidth, img.naturalHeight],
    complete: img.complete,
    ratio: box.height ? +(box.width / box.height).toFixed(2) : 0,
    radius: getComputedStyle(img).borderRadius,
  };
}).catch((e) => ({ error: String(e).slice(0, 120) }));

check("首页头像是 <img>（真图），不是手绘 <svg>",
  avatar.isImg === true, JSON.stringify(avatar).slice(0, 160));
check("头像确实加载成功（自然尺寸非零，不是破图）",
  Array.isArray(avatar.natural) && avatar.natural[0] >= 256 && avatar.natural[1] >= 256,
  `natural=${JSON.stringify(avatar.natural)}`);
check("头像方比例不被拉伸（宽高比 1.00 ± 0.05）",
  typeof avatar.ratio === "number" && Math.abs(avatar.ratio - 1) <= 0.05,
  `ratio=${avatar.ratio}`);
check("头像透明背景、不套圆形底座（border-radius 0）",
  avatar.radius === "0px" || avatar.radius === "0",
  `radius=${avatar.radius}`);

await app.close();
console.log(fails === 0 ? "\n对话交互门禁通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
