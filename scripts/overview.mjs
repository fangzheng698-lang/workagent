/**
 * 生成设计总览图（六宫格，对应参考图版式）。
 * 只选 6 个关键页面，deviceScaleFactor=1，控制总像素避免被沙箱杀。
 */
import { chromium } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const OUT = path.resolve(".shot");
const PICKS = [
  ["01-home.png", "对话 · 首页"],
  ["02-conversation.png", "对话 · 会话执行与工具调用"],
  ["05-tree.png", "会话树 fork"],
  ["07-tools.png", "工具箱 · 隔离状态"],
  ["08-workspace.png", "工作区 · 隔离边界与上下文"],
  ["09-settings.png", "设置"],
];

const cells = PICKS.filter(([f]) => fs.existsSync(path.join(OUT, f))).map(([f, t]) => `
  <figure><img src="${f}" /><figcaption>${t}</figcaption></figure>`).join("");

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#eef2f8;padding:26px;width:1240px;
    font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;color:#17284d}
  header{display:flex;align-items:center;gap:12px;margin-bottom:16px}
  .mark{width:38px;height:38px;border-radius:11px;color:#fff;font-size:20px;font-weight:800;
    display:grid;place-items:center;background:linear-gradient(140deg,#71a6ff,#3869ee);
    box-shadow:0 6px 16px #4d83ee38}
  h1{font-size:20px;letter-spacing:-.5px}
  .sub{font-size:11px;color:#7c8ba5;margin-top:3px}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
  figure{background:#fff;border:1px solid #dfe6f2;border-radius:11px;overflow:hidden;
    box-shadow:0 4px 12px #284a800e}
  img{display:block;width:100%;height:auto}
  figcaption{padding:7px 11px;font-size:11px;color:#435474;font-weight:600;
    border-top:1px solid #eef2f8;background:#fbfcfe}
</style></head><body>
<header><div class="mark">C</div>
  <div><h1>Cerebro Desktop</h1>
  <div class="sub">Pi agent 驱动的桌面工作台 · 基于 pi-agent-desktop 设计系统</div></div>
</header>
<div class="grid">${cells}</div>
</body></html>`;

const tmp = path.join(OUT, "_overview.html");
fs.writeFileSync(tmp, html);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1240, height: 900 }, deviceScaleFactor: 1 });
await page.goto("file://" + tmp, { waitUntil: "load", timeout: 60000 });
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(OUT, "00-overview.png"), fullPage: true });
await browser.close();
console.log("overview ok");
