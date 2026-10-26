/**
 * 编辑重发门禁（差距分析 2.1.2 消息级操作的最后一个缺口）。
 *
 * ② 消息级操作原先只有 复制/重新生成/分支，缺「编辑重发」。本脚本锁死
 * 新增的「编辑并重发」接线：类型有 onEditResend、ChatPage 用 branchFromTurn
 * 分叉后预填 composer、TurnView 在用户消息上挂按钮（且仅在有真实 entryId 时）。
 *
 * 以源级断言为主（纯逻辑只是复用既有 branchFromTurn，无新增纯函数可单测）。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

/** 读文件并剥掉 // 行注释与 /* *\/ 块注释，避免注释里的同名词误导。 */
const strip = (p) => {
  const raw = fs.readFileSync(p, "utf8");
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
};
const turnView = strip("src/TurnView.tsx");
const chatPage = strip("src/pages/ChatPage.tsx");

/* ══════════════ ① 类型层 ══════════════ */

check("TurnActions 类型新增 onEditResend（(turn, entryId) => void）", () => {
  assert.ok(/onEditResend\s*:\s*\(turn:\s*TurnGroup, entryId:\s*string\)\s*=>\s*void/.test(turnView),
    "TurnView.tsx 的 TurnActions 应声明 onEditResend: (turn, entryId) => void");
});

/* ══════════════ ② ChatPage 接线：分叉 + 预填 ══════════════ */

check("ChatPage 实现 onEditResend 且调用 branchFromTurn 分叉", () => {
  assert.ok(/onEditResend\s*:/.test(chatPage), "ChatPage 应定义 onEditResend");
  assert.ok(/rt\.branchFromTurn\(entryId\)/.test(chatPage), "应通过 rt.branchFromTurn(entryId) 分叉");
});

check("onEditResend 分叉成功后把原始提问预填进输入框并聚焦", () => {
  /** 必须落在 `if (r.ok)` 分支里：分叉成功才改输入，失败只 notify。 */
  const i = chatPage.indexOf("onEditResend:");
  const block = chatPage.slice(i, i + 400);
  assert.ok(/r\.ok/.test(block), "应判 r.ok 才预填");
  assert.ok(/setPrompt\(text\)/.test(block), "应 setPrompt(text) 预填原始提问");
  assert.ok(/taRef\.current\?\.focus\(\)/.test(block), "应聚焦输入框");
});

/* ══════════════ ③ TurnView 渲染：按钮且有护栏 ══════════════ */

check("TurnView 在用户消息上渲染 msg-edit 按钮", () => {
  assert.ok(/className="msg-edit"/.test(turnView), "应渲染 className=msg-edit 的按钮");
  assert.ok(/actions\.onEditResend\(turn, actions\.entryIdOf\(turn\)!\)/.test(turnView),
    "按钮应调用 actions.onEditResend(turn, entryId)");
});

check("msg-edit 仅在存在真实 entryId 时渲染（history 回填块无分叉点则隐藏）", () => {
  const i = turnView.indexOf("msg-edit");
  const block = turnView.slice(Math.max(0, i - 220), i + 60);
  assert.ok(/actions\s*&&\s*actions\.entryIdOf\(turn\)/.test(block),
    "按钮外层应判 actions 且 entryIdOf(turn) 真值才渲染");
});

console.log(`\n编辑重发门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
