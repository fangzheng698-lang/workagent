/**
 * 思考块的展示门禁（按「统一过程块」重构后的结构重写）。
 *
 * ## 为什么重写，而不是改选择器
 *
 * 旧版用 `.conversation .process-block`，`.conversation` 这个容器在 UI
 * 重构后已经不存在了，所以它一直报"点不到元素"。
 *
 * 但我上一轮判断"它守的 UI 契约整个消失了"—— **这个判断是错的**。
 * 查了 `src/components.tsx` 才发现：
 *
 *   · `.process-block` / `.process-head` / `.process-body` **都还在**
 *   · 标题格式仍然是「思考过程 · N 行 / M 字」
 *   · `ProcessBlock` 由 `BlockView` 的 thinking 分支调用，是真的在渲染
 *
 * 变的只是**外层容器**：`.conversation` → `.turn-process-body`
 * （thinking 现在作为过程块里的一行 `tp-row` 存在）。
 *
 * 所以正确做法是把容器换对、保留原有断言 —— 而不是把旧断言全部丢掉
 * 重写一套。那会丢掉它本来守得很好的东西（尤其是历史回填）。
 *
 * ## 守的四件事
 *
 * 1. **历史回填不丢思考**：`history()` 曾经刻意跳过 thinking，导致切页/
 *    重开之后思路全没了 —— 用户会以为"模型没想过"。
 * 2. **折叠态能看出可展开**：标题写明「思考过程」+ 行数/字数。
 *    只有一行灰字的话，功能在但用户不知道有全文可看。
 * 3. **能真的展开看到全文**：点开后正文长度接近原始文本。
 * 4. **面板不显示原文**：Inspector 只给"N 段 / M 字"。
 *
 * ## 数据来源的坑
 *
 * 当前默认模型（deepseek-v4-flash）不一定输出 reasoning，所以
 * **不能依赖"发一条消息等思考块出现"**。这里用真实 session 文件里
 * 已有的 thinking 数据来验 —— 先扫文件确认存在，再验界面回填。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/**
 * 找带 thinking 的真实会话：
 * 扫 .cerebro/sessions/*.jsonl，看有没有 `"type":"thinking"` 的内容块。
 */
function findConvWithThinking() {
  const root = path.join(os.homedir(), "CerebroWorkspace");
  const found = [];
  try {
    for (const tenant of fs.readdirSync(root)) {
      const convRoot = path.join(root, tenant, "_conversations");
      if (!fs.existsSync(convRoot)) continue;
      for (const conv of fs.readdirSync(convRoot)) {
        const sessDir = path.join(convRoot, conv, ".cerebro", "sessions");
        if (!fs.existsSync(sessDir)) continue;
        let hits = 0;
        for (const f of fs.readdirSync(sessDir)) {
          if (!f.endsWith(".jsonl")) continue;
          try {
            const s = fs.readFileSync(path.join(sessDir, f), "utf-8");
            hits += (s.match(/"type"\s*:\s*"thinking"/g) ?? []).length;
          } catch { /* 读不到跳过 */ }
        }
        if (hits > 0) found.push({ tenant, conv, hits });
      }
    }
  } catch { /* 无工作区 */ }
  found.sort((a, b) => b.hits - a.hits);
  return found[0] ?? null;
}

const target = findConvWithThinking();
if (!target) {
  console.log("⚠️ 本机 session 文件里没有 thinking 数据（模型未输出推理），跳过");
  console.log("   这不是失败：功能已就绪，等模型输出 reasoning 时自然出现。");
  /**
   * 跳过 = 未验证，不能算通过。
   *
   * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
   * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
   * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
   * 跑批会单独统计为"未验证"，且仍然算不通过。
   */
  process.exit(2);
}
console.log(`真实会话：${target.tenant}/${target.conv}（${target.hits} 个 thinking 块）\n`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `think-${Date.now()}`;

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: target.tenant,
    CEREBRO_CONVERSATION_ID: target.conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(10000);

  /**
   * ## 新容器选择器
   *
   * thinking 现在渲染在**过程折叠体内部**：
   *   `.turn-process` > `.turn-process-body` > `.tp-row` > `.process-block`
   *
   * 实测这个会话有 70 个 `.process-block`，全部在 `.turn-process-body` 内。
   */
  const SEL = ".turn-process-body .process-block";
  const HEAD = ".turn-process-body .process-head";

  /**
   * ## 必须先展开外层过程块，否则元素在 DOM 里但不可见
   *
   * 实测：`processBlock: 70`（元素齐全），但
   * `firstVisible.hidden: true` —— 外层 `.turn-process-body` 带 `hidden`，
   * 因为这一轮有 246 个 tp-row（远超 `TURN_AUTO_OPEN_MAX_ITEMS = 4`），
   * 所以整轮默认折叠。
   *
   * 折叠时 `hidden` 属性让子元素 `display: none`，Playwright 点击会一直
   * 等"element is visible"直到超时 —— 这就是旧版报的那个错。
   *
   * 所以先点外层 header 展开。**这一步本身就是顺带验证**：
   * 展开后思考块能被看到，说明"折叠体里装着思考"这条成立。
   */
  const outerHead = page.locator(".turn-process-head").first();
  if (await outerHead.count()) {
    const expandedAlready = await page.evaluate(() =>
      document.querySelector(".turn-process")?.classList.contains("open") ?? false);
    if (!expandedAlready) {
      await outerHead.click();
      await page.waitForTimeout(600);
    }
    const openNow = await page.evaluate(() =>
      document.querySelector(".turn-process")?.classList.contains("open") ?? false);
    const bodyShown = await page.evaluate(() => {
      const b = document.querySelector(".turn-process-body");
      return b ? !b.hasAttribute("hidden") : false;
    });
    check("过程块可展开（折叠体里的内容能被看到）", openNow && bodyShown,
      `open=${openNow} bodyShown=${bodyShown}`);
  } else {
    check("过程块可展开（折叠体里的内容能被看到）", false, "找不到 .turn-process-head");
  }

  await page.waitForSelector(SEL, { timeout: 15_000 }).catch(() => {});

  /** 历史回填的思考块 */
  const blocks = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)].map((b) => {
      const head = b.querySelector(".process-head");
      const body = b.querySelector(".process-body");
      return {
        cls: b.className,
        head: (head?.innerText ?? "").replace(/\n/g, " ").trim(),
        expanded: !!body,
        bodyLen: body ? (body.textContent ?? "").length : 0,
      };
    });
  }, SEL);

  console.log("   思考块:", JSON.stringify(blocks.slice(0, 3), null, 2));

  check("历史回填保留了思考块（切页/重开后思路不丢）", blocks.length > 0, `count=${blocks.length}`);
  check(
    "回填的思考块是已结束态（默认折叠，不占版面）",
    blocks.length > 0 && blocks.every((b) => /done/.test(b.cls)),
    blocks.map((b) => b.cls).join(" | ").slice(0, 80),
  );
  check(
    "标题写明「思考过程」+ 行数/字数（让用户知道可展开）",
    blocks.some((b) => /思考过程/.test(b.head) && /行/.test(b.head) && /字/.test(b.head)),
    blocks[0]?.head ?? "",
  );
  check(
    "折叠态显示预览（不是空灰条）",
    blocks.some((b) => b.head.length > 12),
    blocks[0]?.head ?? "",
  );

  /* ── 展开看全文 ── */
  if (blocks.length > 0) {
    await page.locator(HEAD).first().click();
    await page.waitForTimeout(500);
    const opened = await page.evaluate((sel) => {
      const b = document.querySelector(sel);
      const body = b?.querySelector(".process-body");
      return {
        expanded: !!body,
        bodyLen: body ? (body.textContent ?? "").length : 0,
        text: (body?.textContent ?? "").slice(0, 60),
      };
    }, SEL);
    console.log("   展开后:", JSON.stringify(opened));
    check("点击后能展开看到全文", opened.expanded && opened.bodyLen > 20, `len=${opened.bodyLen}`);
    check("展开的内容是推理文本（非占位符）", opened.bodyLen > 20 && !/加载|暂无/.test(opened.text), opened.text);

    /* 再点一次收起，确认可回折 */
    await page.locator(HEAD).first().click();
    await page.waitForTimeout(400);
    const closed = await page.evaluate((sel) => !!document.querySelector(sel)?.querySelector(".process-body"), SEL);
    check("再点一次可收起（反复可展开）", !closed);

    /**
     * 收起后若超过 10 行，必须仍能看到摘要，且摘要不超过 10 行。
     * 展开后的 bodyLen 用来证明全文没被摘要替换掉。
     */
    const capped = await page.evaluate((sel) => {
      const b = document.querySelector(sel);
      const body = b?.querySelector(".process-body.summary");
      const more = b?.querySelector(".process-more");
      const n = body ? (body.textContent ?? "").split("\n").length : 0;
      return { hasSummary: !!body, lines: n, more: more?.textContent ?? "" };
    }, SEL);
    if (opened.bodyLen > 400) {
      check("超过 10 行时折叠仍留摘要", capped.hasSummary, JSON.stringify(capped));
      check("折叠摘要不超过 10 行", capped.lines > 0 && capped.lines <= 10, `${capped.lines} 行`);
      check("摘要写明还有多少行", /还有 \d+ 行/.test(capped.more), capped.more);
    }
  }

  /* ── 面板边界：只元数据，不出现全文 ── */
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /对话信息/.test(b.textContent || ""));
    btn?.click();
  });
  await page.waitForTimeout(1200);

  const panelThinking = await page.evaluate(() => {
    return [...document.querySelectorAll(".conv-timeline .tl-row")]
      .filter((r) => /思考/.test(r.innerText || ""))
      .map((r) => (r.innerText || "").replace(/\n/g, " ").trim());
  });

  console.log("   面板思考行:", JSON.stringify(panelThinking.slice(0, 2)));
  check(
    "面板思考行只显示元数据（不含推理原文）",
    panelThinking.every((s) => s.length < 60),
    panelThinking[0]?.slice(0, 60) ?? "(无思考行)",
  );

  console.log("");
  console.log(fails === 0 ? "思考块展示验证通过" : `${fails} 项失败`);
} finally {
  await app.close().catch(() => {});
  /**
   * 清理临时目录。
   *
   * 脚本自建 launch（没走 e2e-harness），所以清理也得自己做。
   * 实测不清会累积：这类目录含完整 Electron userData，单个几十 MB，
   * 累积上百个之后会拖慢后续 E2E 并造成假红。
   */
  try {
    fs.rmSync(path.join(os.tmpdir(), `cortex-${run}-ud`), { recursive: true, force: true });
  } catch { /* 清理失败不影响结论 */ }
}

process.exit(fails === 0 ? 0 : 1);
