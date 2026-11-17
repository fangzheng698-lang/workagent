/**
 * 拖拽附件门禁。
 *
 * ## 这个门禁防的是什么
 *
 * 用户报过：「为什么不能直接把文件拖进来，非要点击打开文件？」。
 * 查下来不是没实现 —— onDrop 一直存在，但从 Electron 32 起
 * **非标准的 `File.path` 被移除**，而那段代码读的正是它：
 *
 * ```ts
 * const paths = Array.from(e.dataTransfer.files).map(filePathOf).filter(Boolean);
 * ```
 *
 * `filePathOf` 恒返回 `""` → `filter(Boolean)` 后是空数组 → 虚线框闪一下，
 * 附件条什么都没加。**不报错、不抛异常**，是最难查的一类静默失败。
 *
 * 所以这个门禁必须验到**真实路径进了附件条**，而不是"onDrop 被调用了"。
 * 只验后者的话，缺陷时代码也"通过"（onDrop 确实被调用，只是结果为空）。
 *
 * ## 为什么要用真实 Electron 窗口
 *
 * `webUtils.getPathForFile` 只在 Electron 的 preload 里存在，Node 里没有。
 * 用 esbuild 打包纯逻辑测的话，测的是"桥接不存在时的兜底分支"，等于没测
 * 真正修好的那条路。所以这里起真窗口 + CDP 派发真实拖拽事件。
 *
 * 同时验**修复必须覆盖的场景**：普通文件、压缩包、文件夹、多选混合。
 * 只测 .txt 的话，拖文件夹仍然坏着也不会被发现（文件夹走的标记逻辑
 * 是另一条分支）。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";

/**
 * 剥注释后再做源码断言。
 *
 * 不剥的话，注释/字符串里出现的同名符号会让断言**恒真** —— 这个仓库
 * 已经踩过一次（见 AGENTS.md 第 4 节）。
 */
const stripComments = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── ① 纯逻辑：attachment-note 的类型标注 ── */
{
  const { build } = await import("esbuild");
  const tmp = `/tmp/verify-drop-${Date.now()}.mjs`;
  await build({
    entryPoints: ["src/attachment-note.ts"],
    bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
  });
  const mod = await import(`file://${tmp}?t=${Date.now()}`);
  fs.rmSync(tmp, { force: true });

  check("目录标注为「先 ls」", mod.attachmentNote("/x/y", true).includes("ls"));
  check("zip 标注为「先解压」", mod.attachmentNote("/x/a.zip").includes("解压"));
  check("视频标注为「抽帧」", mod.attachmentNote("/x/a.mp4").includes("抽帧"));
  check("普通文本不额外标注", mod.attachmentNote("/x/a.txt") === "");
  check("隐藏文件不误判扩展名", mod.extOf("/x/.env") === "");
  check("pdf 角标是 PDF", mod.attachmentKind("/x/a.pdf") === "PDF");
  check("目录角标优先于扩展名", mod.attachmentKind("/x/notes.md", true) === "DIR");
  check("未知扩展名取前四位大写", mod.attachmentKind("/x/a.sketch") === "SKET");
  check("未知类型 isDir 缺省时不猜目录", mod.attachmentNote("/x/noext") === "");

  const list = mod.formatAttachmentList([{ path: "/x/a.txt" }, { path: "/x/d", isDir: true }]);
  check("清单里目录行带说明", list.includes("/x/d") && list.includes("ls"), JSON.stringify(list.slice(0, 60)));

  const stored = `你看看这个\n\n[附加文件]\n${mod.formatAttachmentList([
    { path: "/Users/qz/Desktop/报价函.docx" },
    { path: "/Users/qz/Downloads/资料夹", isDir: true },
  ])}`;
  const shown = mod.splitUserAttachments(stored);
  check("展示层只留用户自己的话", shown.text === "你看看这个", JSON.stringify(shown.text));
  check("展示层抽出文件卡片", shown.files.length === 2 && shown.files[0].path.endsWith("报价函.docx"));
  check("目录卡片仍能认出目录", shown.files[1].isDir === true);
  check("气泡不再露出读法说明", !shown.text.includes("pandoc") && !shown.text.includes("先 ls"));
  check("正文里的普通路径不当成附件", mod.splitUserAttachments("看一下 /tmp/a.txt 这行").files.length === 0);
  const goal = `目标正文\n\n相关文件：\n${mod.formatAttachmentList([{ path: "/tmp/计划.pdf" }])}`;
  check("目标模式的相关文件也能拆成卡片", mod.splitUserAttachments(goal).files[0]?.path === "/tmp/计划.pdf");
}

/* ── ② 源码级接线：确认走的是 webUtils 而非已移除的 File.path ── */
{
  const composer = stripComments(fs.readFileSync("src/Composer.tsx", "utf8"));
  check("Composer 通过 window.cerebro.pathsForFiles 取路径", /pathsForFiles/.test(composer));
  check("Composer 不再把 File.path 当主路径", !/return\s+anyFile\.path\s*\?\?/.test(composer));

  const preload = stripComments(fs.readFileSync("electron/preload.ts", "utf8"));
  check("preload 引入 webUtils", /import\s*\{[^}]*webUtils[^}]*\}\s*from\s*"electron"/.test(preload));
  check("preload 用 getPathForFile 实现", /getPathForFile\s*\(/.test(preload));

  const page = stripComments(fs.readFileSync("src/pages/ChatPage.tsx", "utf8"));
  check(
    "对话页根节点挂了拖拽投放",
    /className=\{`chat-page[^`]*`\}\s*\{\.\.\.pageDnd\}/.test(page),
  );
  check("onDrop 走 pathsFromFiles", /pathsFromFiles\s*\(/.test(page));
  /* 拖拽态要真的挂到页面根节点上，否则整页蒙版提示永远不出现 */
  check("拖拽态拼进页面根 class", /drag.*\?\s*" dragging"/.test(page));

  const turn = stripComments(fs.readFileSync("src/TurnView.tsx", "utf8"));
  const blocks = stripComments(fs.readFileSync("src/components.tsx", "utf8"));
  check("对话气泡走附件拆分", /splitUserAttachments/.test(turn) && /splitUserAttachments/.test(blocks));
  check("已发送附件画成卡片", /SentFileChips/.test(turn) && /className=\"sent-file\"/.test(blocks));
  check("模型侧仍保留读法说明", /formatAttachmentList/.test(page));
}

/* ── ③ 真窗口：真实拖拽落盘路径进附件条 ── */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-drop-"));
const fileA = path.join(tmpRoot, "report.txt");
const fileZip = path.join(tmpRoot, "pack.zip");
const dirD = path.join(tmpRoot, "资料夹");
fs.writeFileSync(fileA, "hello");
fs.writeFileSync(fileZip, "PK\u0003\u0004fake");
fs.mkdirSync(dirD);
fs.writeFileSync(path.join(dirD, "in.txt"), "x");

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `drop-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/**
 * 派发一次真实拖拽（落点在对话页，不是输入框 —— 这正是要验的扩大范围）。
 *
 * 走主进程 CDP 的 `Input.dispatchDragEvent`：Playwright 没有暴露拖放派发，
 * 而 `page.dispatchEvent` 造出来的 DragEvent 不带 `dataTransfer.files`
 * 的磁盘落地信息，`webUtils.getPathForFile` 会返回空串 —— 那就测不到
 * 真正修好的路径，只能测到兜底分支。
 *
 * debugger 只 attach 一次：重复 attach 会抛
 * `Debugger is already attached to the target`。
 */
let dbgAttached = false;
async function dropFiles(files, point = { x: 300, y: 260 }) {
  const data = {
    items: files.map((f) => ({ mimeType: "application/octet-stream", data: "", title: path.basename(f) })),
    files,
    dragOperationsMask: 1,
  };
  await app.evaluate(async ({ webContents }, payload) => {
    const wc = webContents.getAllWebContents()[0];
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const { x, y, data: d } = payload;
    await wc.debugger.sendCommand("Input.dispatchDragEvent", { type: "dragEnter", x, y, data: d });
    await wc.debugger.sendCommand("Input.dispatchDragEvent", { type: "dragOver", x, y, data: d });
    await wc.debugger.sendCommand("Input.dispatchDragEvent", { type: "drop", x, y, data: d });
  }, { x: point.x, y: point.y, data });
  dbgAttached = true;
  await page.waitForTimeout(700);
}

const chips = () =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll(".attach-chip")).map((el) => el.getAttribute("title") ?? ""),
  );

/* 落点先确认在对话页上（不在输入框里）—— 验证"整页可投放" */
const zone = await page.evaluate(() => {
  const chat = document.querySelector(".chat-page")?.getBoundingClientRect();
  const composer = document.querySelector(".composer-wrap")?.getBoundingClientRect();
  return chat && composer
    ? { x: chat.x, y: chat.y, w: chat.width, h: chat.height, cTop: composer.top }
    : null;
});
check("页面结构可定位（对话页 + 输入框）", Boolean(zone));

await dropFiles([fileA]);
let got = await chips();
check("拖单个文件 → 附件条出现该路径", got.includes(fileA), JSON.stringify(got));
check("拖拽拿到的不是空串", got.every(Boolean), JSON.stringify(got));

await dropFiles(fileZip ? [fileZip] : []);
got = await chips();
check("拖压缩包 → 进入附件条", got.includes(fileZip), JSON.stringify(got));

await dropFiles([dirD]);
got = await chips();
check("拖文件夹 → 进入附件条", got.includes(dirD), JSON.stringify(got));

await dropFiles([fileA, fileZip]);
got = await chips();
check("多选混合不重复累积（Set 去重）", got.filter((p) => p === fileA).length === 1, JSON.stringify(got));

/* 拖拽后不该把界面导航走（Chromium 默认会把文件当导航目标） */
const url = page.url();
check("拖放后页面未被替换成文件", url.includes("index.html") || url.startsWith("http"), url);

/* 目录标记应写进消息：发一条看 [附加文件] 块的措辞 */
const withNote = await page.evaluate(async () => {
  const ta = document.querySelector(".composer-input");
  if (!ta) return null;
  /* 直接读发送前的组装结果不现实（在闭包里），改为验纯函数接线已覆盖；
     这里只确认附件条里有目录 chip，说明 isDir 有据可依 */
  return Array.from(document.querySelectorAll(".attach-chip")).map((el) => el.getAttribute("title"));
});
check("附件条仍持有目录路径（供类型标注）", Array.isArray(withNote) && withNote.includes(dirD));

/* ── ④ 长文件名下的删除按钮必须可见可点 ──
 *
 * ## 这条防的是什么
 *
 * 用户反馈「传错了没法删除」。查下来按钮**在 DOM 里存在、也确实绑了
 * onClick**，但长文件名把它顶出了 chip：chip 有 `max-width: 220px` +
 * `overflow: hidden`，文件名作为裸文本节点时 `text-overflow: ellipsis`
 * 不生效（它只作用于元素盒子），于是文字不省略、把按钮推到容器外。
 * 实测 35 字符的中文 docx 名把按钮推到 chip 外 111px（btnLeft 597 vs
 * chipRight 486），用户完全看不见。
 *
 * ## 为什么必须用 elementFromPoint 而不只是比坐标
 *
 * 坐标比大小只能证明几何上没溢出，证明不了"点得到" —— 祖先上的
 * overflow/pointer-events、覆盖层都会让坐标正确的按钮点不中。
 * elementFromPoint 是浏览器真实命中测试，它就是用户点击时走的那条路径。
 */
const longName = path.join(tmpRoot, "（服务）-网络安全重保服务采购项目需求表--专业证书版.docx");
fs.writeFileSync(longName, "x");
await dropFiles([longName]);

const chipGeo = await page.evaluate(() => {
  const chips = Array.from(document.querySelectorAll(".attach-chip"));
  const chip = chips.find((c) => c.getAttribute("title")?.includes("专业证书版"));
  if (!chip) return { found: false };
  const btn = chip.querySelector("button");
  if (!btn) return { found: true, hasBtn: false };
  const cr = chip.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const nameEl = chip.querySelector(".attach-name");
  const hit = document.elementFromPoint((br.left + br.right) / 2, (br.top + br.bottom) / 2);
  return {
    found: true,
    hasBtn: true,
    inView: br.right <= cr.right + 1 && br.left >= cr.left - 1 && br.width > 0,
    hitBtn: Boolean(hit && (hit === btn || btn.contains(hit))),
    /* 文件名应被省略（长名必须收缩），否则说明它没被包进可收缩容器 */
    nameEllipsis: nameEl ? nameEl.scrollWidth > nameEl.clientWidth + 1 : null,
    geo: `chip=${Math.round(cr.left)}-${Math.round(cr.right)} btn=${Math.round(br.left)}-${Math.round(br.right)}`,
  };
});
check("长文件名下删除按钮仍存在", chipGeo.found && chipGeo.hasBtn, JSON.stringify(chipGeo));
check("长文件名下删除按钮未溢出 chip", chipGeo.inView === true, chipGeo.geo);
check("长文件名下删除按钮可真实命中", chipGeo.hitBtn === true, chipGeo.geo);
check("长文件名被省略显示（而非把按钮顶出去）", chipGeo.nameEllipsis === true);

/* 真点一下：附件必须真的消失 */
const chipsBefore = await page.evaluate(() => document.querySelectorAll(".attach-chip").length);
await page.evaluate(() => {
  const chips = Array.from(document.querySelectorAll(".attach-chip"));
  const chip = chips.find((c) => c.getAttribute("title")?.includes("专业证书版"));
  chip?.querySelector("button")?.click();
});
await page.waitForTimeout(400);
const chipsAfter = await page.evaluate(() =>
  Array.from(document.querySelectorAll(".attach-chip")).map((el) => el.getAttribute("title")),
);
check(
  "点删除后该附件被移除",
  chipsAfter.length === chipsBefore - 1 && !chipsAfter.some((t) => t?.includes("专业证书版")),
  `${chipsBefore} → ${chipsAfter.length}`,
);

await app.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log("");
console.log(fails === 0 ? "拖拽附件门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
