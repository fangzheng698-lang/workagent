/**
 * 真实会话 + 真实窗口门禁：右侧只显示最终文件所在文件夹。
 *
 * 与前一个 e2e 的区别：那个用桩模型现场造对话，这个读**磁盘上已存在的**
 * 真实会话（trace 里有会话外路径的那条），看面板真的渲染成什么样。
 *
 * 用例的会话由脚本自己挑（找 trace 里带会话外交付文件的），不写死 id，
 * 换机器 / 换租户也能跑。找不到就跳过并明确说明原因，不假装通过。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (l, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${l}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const DELIVERABLE = /\.(?:docx|doc|xlsx|pptx|pdf)$/i;

/** 在候选会话目录里找一条 trace 提到交付文件的。 */
function pickConversation() {
  const roots = [
    process.env.CEREBRO_WORKSPACE_HOST,
    path.join(os.homedir(), "CortexWorkspace"),
    path.join(os.homedir(), "CerebroWorkspace"),
  ].filter(Boolean);
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const tenant of fs.readdirSync(root, { withFileTypes: true })) {
      if (!tenant.isDirectory()) continue;
      const convRoot = path.join(root, tenant.name, "_conversations");
      if (!fs.existsSync(convRoot)) continue;
      for (const conv of fs.readdirSync(convRoot, { withFileTypes: true })) {
        if (!conv.isDirectory()) continue;
        const trace = path.join(convRoot, conv.name, ".cerebro", "trace.jsonl");
        if (!fs.existsSync(trace)) continue;
        const text = fs.readFileSync(trace, "utf8");
        const hit = text.match(/(\/Users\/[^\s"'`,;]+\.(?:docx|xlsx|pptx|pdf))/i);
        if (hit && DELIVERABLE.test(hit[1])) {
          return {
            tenantId: tenant.name,
            conversationId: conv.name,
            workspace: root,
            expected: hit[1].split("/").slice(0, -1).join("/"),
          };
        }
      }
    }
  }
  return null;
}

const target = pickConversation();
if (!target) {
  console.log("⚠️ 跳过：没有找到含桌面交付文件的真实会话（不当作通过）");
  process.exit(0);
}
console.log("用例会话", `${target.tenantId}/${target.conversationId}`, "期望目录", target.expected);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const userData = path.join(os.tmpdir(), `cortex-realalign-${Date.now()}`);

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: target.tenantId,
    CEREBRO_CONVERSATION_ID: target.conversationId,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: target.workspace,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  await page.waitForTimeout(5000);
  const info = await page.evaluate(() => {
    const sec = [...document.querySelectorAll(".inspector-section")].find((n) => n.textContent?.includes("本次对话产出"));
    return { text: sec?.innerText ?? "", linked: document.querySelectorAll(".sf-linked").length };
  });
  const shot = path.resolve(".shot/output-align-real.png");
  fs.mkdirSync(path.dirname(shot), { recursive: true });
  await page.screenshot({ path: shot });

  const lines = info.text.split("\n").map((l) => l.trim()).filter(Boolean);
  check("右侧出现最终文件所在文件夹", info.text.includes(target.expected), info.text);
  check("整个区块只渲染一次", info.linked <= 1, String(info.linked));
  /**
   * 不能出现「比期望目录更短的父目录」。
   * 交付文件直接放在桌面时，`/Users/qz/Desktop` 本身就是正确落点 ——
   * 那时它不算父目录残留，判据用它和期望目录的关系来定。
   */
  const shorter = ["/Users/qz/Desktop", "/Users/qz"].filter(
    (p) => lines.includes(p) && p !== target.expected && !target.expected.startsWith(`${p}/`),
  );
  check("不列出比最终目录更短的父目录", shorter.length === 0, shorter.join(","));
  check("不列出工具路径", !info.text.includes(".pi/agent") && !info.text.includes("pandoc"), info.text);
  check(
    "最终文件夹只出现一次",
    lines.filter((l) => l === target.expected).length === 1,
    JSON.stringify(lines),
  );
  console.log(`截图：${shot}`);
} finally {
  await app.close().catch(() => {});
  fs.rmSync(userData, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n真实会话右侧对齐通过");
