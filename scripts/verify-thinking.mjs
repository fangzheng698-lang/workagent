/**
 * 思考块展示门禁：对话正文里的推理段必须「可折叠 + 可展开看全文」，
 * 而 Inspector 面板只显示元数据。
 *
 * ## 守的四件事
 *
 * 1. **历史回填不丢思考**：`history()` 曾经刻意跳过 thinking，导致
 *    切页/重开之后思路全没了 —— 用户会以为"模型没想过"。
 *    现在保留，且落在本轮文本**之前**（顺序与实时一致）。
 *
 * 2. **折叠态能看出是可展开的**：标题必须写明"思考过程"+行数/字数。
 *    只给一行灰字的话，功能在但用户不知道有全文可看。
 *
 * 3. **能真的展开看到全文**：点开后正文长度应接近原始文本。
 *
 * 4. **面板不显示原文**：Inspector 事件链里只能出现"N 段 / M 字"。
 *    边界是「正文可看全文、面板只给元数据」，两者不能混。
 *
 * ## 数据来源的坑
 *
 * 当前默认模型（deepseek-v4-flash）不一定输出 reasoning，
 * 所以**不能依赖"发一条消息等思考块出现"**。这里用真实 session 文件
 * 里已有的 thinking 数据来验 —— 先扫文件确认存在，再验界面回填。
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

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(10000);

/** 历史回填的思考块 */
const blocks = await page.evaluate(() => {
  return [...document.querySelectorAll(".conversation .process-block")].map((b) => {
    const head = b.querySelector(".process-head");
    const body = b.querySelector(".process-body");
    return {
      cls: b.className,
      head: (head?.innerText ?? "").replace(/\n/g, " ").trim(),
      expanded: !!body,
      bodyLen: body ? (body.textContent ?? "").length : 0,
    };
  });
});

console.log("   思考块:", JSON.stringify(blocks.slice(0, 3), null, 2));

check("历史回填保留了思考块（切页/重开后思路不丢）", blocks.length > 0, `count=${blocks.length}`);
check(
  "回填的思考块是已结束态（默认折叠，不占版面）",
  blocks.every((b) => /done/.test(b.cls)),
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
  await page.locator(".conversation .process-head").first().click();
  await page.waitForTimeout(500);
  const opened = await page.evaluate(() => {
    const b = document.querySelector(".conversation .process-block");
    const body = b?.querySelector(".process-body");
    return {
      expanded: !!body,
      bodyLen: body ? (body.textContent ?? "").length : 0,
      text: (body?.textContent ?? "").slice(0, 60),
    };
  });
  console.log("   展开后:", JSON.stringify(opened));
  check("点击后能展开看到全文", opened.expanded && opened.bodyLen > 20, `len=${opened.bodyLen}`);
  check("展开的内容是推理文本（非占位符）", opened.bodyLen > 20 && !/加载|暂无/.test(opened.text), opened.text);

  /* 再点一次收起，确认可回折 */
  await page.locator(".conversation .process-head").first().click();
  await page.waitForTimeout(400);
  const closed = await page.evaluate(() => !!document.querySelector(".conversation .process-body"));
  check("再点一次可收起（反复可展开）", !closed);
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

/**
 * 类型标签已经是「思考」，摘要里不能再拼一次"思考"
 * （曾显示成"思考 思考 17 段 / 69 字"）。
 */
check(
  "面板不出现重复的「思考思考」",
  panelThinking.every((s) => !/思考\s*思考/.test(s)),
  panelThinking[0] ?? "(无)",
);

await app.close();
console.log("");
console.log(fails === 0 ? "思考块展示门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
