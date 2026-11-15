/**
 * 用户消息操作条门禁。
 *
 * 旧实现把「编辑」接成会话树分叉：entryId 对不上时 navigateTree 抛
 * `Entry not found`，点一下就报错。复制也只挂在助手答复上，用户气泡没有。
 *
 * 现在锁死豆包式行为：
 *   · 编辑只把原文填回输入框，不调用 branchFromTurn
 *   · 复制走已有的 copyText，不依赖 entryId
 *   · 操作条默认隐藏，只有停在这条用户消息上才出现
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
const css = fs.readFileSync("src/styles.css", "utf8");

check("TurnActions 用 onEditUser(text)，不再要求 entryId 才能编辑", () => {
  assert.ok(/onEditUser\s*:\s*\(text:\s*string\)\s*=>\s*void/.test(turnView),
    "TurnActions 应声明 onEditUser: (text) => void");
  assert.equal(/onEditResend/.test(turnView), false, "不应再声明 onEditResend");
});

check("用户气泡操作条不依赖 entryId，复制和编辑都直接用气泡文本", () => {
  assert.ok(/className="user-msg-bar"/.test(turnView), "应渲染 user-msg-bar");
  assert.ok(/actions\.onCopy\(turn\.user\.text/.test(turnView), "复制应传用户文本");
  assert.ok(/actions\.onEditUser\(turn\.user\.text/.test(turnView), "编辑应传用户文本");
  assert.equal(/className="msg-edit"/.test(turnView), false, "不应再渲染会走分叉的 msg-edit");
});

check("ChatPage 的编辑只填回输入框，不调用 branchFromTurn", () => {
  const i = chatPage.indexOf("onEditUser:");
  assert.ok(i >= 0, "ChatPage 应定义 onEditUser");
  const block = chatPage.slice(i, i + 500);
  assert.ok(/setPrompt\(next\)/.test(block), "应 setPrompt 预填原文");
  assert.ok(/taRef\.current\?\.focus\(\)/.test(block), "应聚焦输入框");
  assert.equal(/branchFromTurn/.test(block), false, "编辑路径不得分叉");
});

check("操作条默认隐藏，只有停在用户消息上才出现", () => {
  assert.ok(/\.user-msg-bar\s*\{[^}]*opacity:\s*0/.test(css), "默认 opacity 0");
  assert.ok(/\.message\.user:hover \.user-msg-bar/.test(css), "hover 用户消息才显形");
  assert.ok(/pointer-events:\s*none/.test(css.slice(css.indexOf(".user-msg-bar"))), "隐藏时不挡点击");
});

console.log(`\n用户消息操作条门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
