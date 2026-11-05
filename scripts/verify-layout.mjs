/**
 * 侧栏布局门禁：会话列表必须独占侧栏剩余高度，下方不留死白。
 *
 * ## 这条门禁守的是什么
 *
 * 用户反馈"左侧有部分会话记录被白色面板遮盖"。排查结论不是浮层遮挡
 * （elementFromPoint 全链命中 .recent-item 自身，overlays 为空），
 * 而是 `.recent-scroll` 与 `.sidebar-spacer` **都是 `flex: 1`**，
 * 把侧栏剩余空间对半分：920px 高窗口下剩余 350px → 列表 175px、
 * 下方死白 175px。会话一多，列表只露 4 条就被切断，下面一大片纯白，
 * 视觉上就是"被白色面板盖住了"。
 *
 * ## 为什么必须是真窗口
 *
 * flex 分配是**运行时布局结果**，静态读 CSS 只能看到 `flex:1` 字面量，
 * 看不出"两个 flex:1 平分"这个后果。只有真实渲染后才能量到
 * 列表高度 / 空白高度 / 可见条数。verify-ui.mjs 跑在无桥接的浏览器里
 * 且断言的是文案，量不了这个 —— 所以单独一个门禁。
 *
 * ## 阈值怎么定的
 *
 * 用"关系式断言"而不是魔法数字：列表底部到身份行顶部的空隙，
 * 必须小于单条会话行高（38px）。只要还残留半块空白就能被抓住；
 * 同时不锁死具体像素，窗口高度/字体调整不会误报。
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
const RUN_ID = `layout-${Date.now()}`;

/** ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node，窗口不创建。必须删。 */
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
    /** 独立 userData / 工作区：不污染真实设置与记忆 */
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
/**
 * 冷启动时模块还没执行完，固定等 6 秒会量到空文档。等侧栏出现再量。
 *
 * ★ 但 `.profile` 出现**不代表会话行已经渲染**：页脚是静态结构，
 *   会话行要等主进程 conversations() 回来 + React 提交（实测约 360ms）。
 *   只等 .profile 就在这里取 `.recent-item` 当模板，会拿到 null，
 *   下面"注入 20 条"的循环一条都插不进去 —— 然后 scrollHeight 当然
 *   等于 clientHeight，门禁报"不能滚动"。这是**空跑导致的假红**
 *   （2026-11-05 实测：连续三次稳定复现，itemCount=0）。
 *
 *   所以必须显式等真会话行出现。干净环境下本来就有当前会话这一条，
 *   等不到说明应用真的没起来，那才该红。
 */
await page.waitForSelector(".profile", { timeout: 30000 });
await page.waitForSelector(".recent-scroll .recent-item", { timeout: 30000 });

const m = await page.evaluate(() => {
  const scroll = document.querySelector(".recent-scroll");
  const spacer = document.querySelector(".sidebar-spacer");
  const profile = document.querySelector(".profile");
  if (!scroll || !spacer || !profile) {
    return { error: `missing nodes: scroll=${!!scroll} spacer=${!!spacer} profile=${!!profile}` };
  }

  const rowH = scroll.querySelector(".recent-item")?.getBoundingClientRect().height || 38;

  /**
   * 注入 20 条：即便真实会话很少，也要把"多会话"这个场景量出来。
   * 必须插进 `.recent-list`：直接挂到 `.recent-scroll` 上会变成 flex 子项，
   * 被 shrink 掉，scrollHeight 不再增长，门禁会误报「不能滚」。
   */
  const proto = scroll.querySelector(".recent-item");
  const host = scroll.querySelector(".recent-list") || scroll;
  /**
   * 记下注入条数：模板拿不到（proto=null）时这里是 0。
   * 少记这一笔，"没注入 → 不溢出"会被读成"产品不能滚"，
   * 断言与根因就错位了（2026-11-05 踩过）。
   */
  let injected = 0;
  if (proto) {
    for (let i = 0; i < 20; i++) {
      const c = proto.cloneNode(true);
      const span = c.querySelector("span");
      if (span) span.textContent = `layout-probe-${i}`;
      c.classList.remove("selected");
      host.appendChild(c);
      injected++;
    }
  }

  const listRect = scroll.getBoundingClientRect();
  const profileRect = profile.getBoundingClientRect();
  const footer = document.querySelector(".app-footer");
  const footerRect = footer?.getBoundingClientRect();
  const sidebar = document.querySelector(".sidebar");
  const sidebarRect = sidebar?.getBoundingClientRect();
  /**
   * 页脚画进侧栏 = 最后一条会话被挡住。
   * 用几何重叠而不是 z-index 字面量：字面量改了、绘制顺序没改，门禁必须仍红。
   */
  const footerOverlap = footerRect && sidebarRect
    ? Math.max(0, Math.min(footerRect.right, sidebarRect.right) - Math.max(footerRect.left, sidebarRect.left))
    : 0;
  /** 滚到底后再量：最后一条若被身份行盖住，点击点会命中 profile 而不是会话行。 */
  scroll.scrollTop = scroll.scrollHeight;
  const probeY = Math.min(listRect.bottom, profileRect.top) - 4;
  const probeX = listRect.left + 24;
  const hit = document.elementFromPoint(probeX, probeY);
  const lastHitOk = !!hit && (hit.closest(".recent-item") != null || hit.closest(".recent-scroll") != null)
    && hit.closest(".profile") == null
    && hit.closest(".app-footer") == null;

  /**
   * ★ 光看 scrollH > clientH 抓不住「overflow: visible」。
   *
   * overflow-y: visible 时内容照样撑出 scrollHeight（965 > 609），
   * 但它**不可滚动**，而是直接画到身份行下面被裁掉 —— 正是这条门禁
   * 要防的那个缺陷。实测变异验证：只改 overflow-y 时原断言仍绿。
   *
   * 所以必须真滚一下看 scrollTop 能不能动。
   */
  scroll.scrollTop = 0;
  const topAt0 = scroll.scrollTop;
  scroll.scrollTop = 99999;
  const topAtMax = scroll.scrollTop;
  const reallyScrollable = topAtMax > topAt0;
  const overflowY = getComputedStyle(scroll).overflowY;
  // 复位，别让后面的位置断言量在滚动过的状态上
  scroll.scrollTop = 0;

  return {
    rowH: Math.round(rowH),
    listH: Math.round(listRect.height),
    clientH: scroll.clientHeight,
    scrollH: scroll.scrollHeight,
    injected,
    overflowY,
    reallyScrollable,
    topAtMax: Math.round(topAtMax),
    itemCount: scroll.querySelectorAll(".recent-item").length,
    visibleItems: Math.floor(scroll.clientHeight / rowH),
    /** 列表底 → 身份行顶 的空隙：死白高度 */
    gap: Math.round(profileRect.top - listRect.bottom),
    spacerH: Math.round(spacer.getBoundingClientRect().height),
    footerOverlap: Math.round(footerOverlap),
    lastHitOk,
    hit: hit ? hit.className : "",
    /** 左身份行与右页脚必须是同一条底栏：顶边、底边、高度都对齐 */
    barDeltaTop: footerRect ? Math.round(profileRect.top - footerRect.top) : null,
    barDeltaBottom: footerRect ? Math.round(profileRect.bottom - footerRect.bottom) : null,
    profileH: Math.round(profileRect.height),
    footerH: footerRect ? Math.round(footerRect.height) : null,
  };
});

console.log(JSON.stringify(m, null, 2));
console.log("");

check("侧栏关键节点齐全", !m.error, m.error || "");

if (!m.error) {
  /**
   * ★ 核心断言：列表与身份行之间不能有可观的空隙。
   * 旧实现（两个 flex:1 平分）这里会是 175px —— 远超一行 38px。
   */
  check(
    "会话列表下方无死白（空隙 < 一行高度）",
    m.gap < m.rowH,
    `gap=${m.gap}px rowH=${m.rowH}px spacerH=${m.spacerH}px`,
  );

  /** 列表高度应随内容/窗口伸展，而不是被固定压到很矮 */
  check(
    "列表高度占满剩余空间（≥ 8 行）",
    m.visibleItems >= 8,
    `可见 ${m.visibleItems} 条 / 共 ${m.itemCount} 条，listH=${m.listH}px`,
  );

  /**
   * 内容超出必须可滚动（而不是溢出到身份行下面被裁掉）。
   *
   * 先断言"探针真的注进去了"：injected=0 时 scrollH===clientH 是必然的，
   * 那是**没测到**，不是"不能滚"。把它和真正的产品缺陷分开报，
   * 否则看门禁的人会去翻 CSS，其实问题在数据准备。
   */
  check(
    "滚动探针注入成功（有模板行可克隆）",
    m.injected === 20,
    `injected=${m.injected} itemCount=${m.itemCount}`,
  );
  check(
    "内容超出时可滚动（scrollH > clientH 且 overflow 生效）",
    m.injected > 0 && m.scrollH > m.clientH,
    `scrollH=${m.scrollH} clientH=${m.clientH} injected=${m.injected}`,
  );
  /**
   * 真滚一下：scrollTop 必须能离开 0。
   * overflow-y:visible 时上一条仍然绿（内容撑高了），但这条会红 ——
   * 那才是"溢出到身份行下面被裁掉"的真缺陷。
   */
  check(
    "overflow 真的生效（scrollTop 可移动）",
    m.reallyScrollable && m.overflowY !== "visible",
    `overflowY=${m.overflowY} topAtMax=${m.topAtMax}px`,
  );

  /** spacer 不该再抢空间 */
  check("撑开块不再平分空间", m.spacerH === 0, `spacerH=${m.spacerH}px`);

  /** 主区页脚不能画进侧栏，否则最底下那条会话被 cortex 页脚挡住 */
  check("页脚不盖住侧栏", m.footerOverlap === 0, `overlap=${m.footerOverlap}px`);
  check(
    "左右底栏顶边对齐",
    m.barDeltaTop === 0,
    `profile.top - footer.top = ${m.barDeltaTop}px`,
  );
  check(
    "左右底栏底边对齐",
    m.barDeltaBottom === 0,
    `profile.bottom - footer.bottom = ${m.barDeltaBottom}px`,
  );
  check(
    "左右底栏同高",
    m.profileH === m.footerH,
    `profileH=${m.profileH}px footerH=${m.footerH}px`,
  );
  check("滚到底后最后一条不被身份行或页脚盖住", m.lastHitOk === true, `hit=${m.hit}`);
}

await app.close();
console.log(fails === 0 ? "\n布局门禁通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
