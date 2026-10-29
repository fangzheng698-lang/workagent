/**
 * 对话框斜杠命令门禁。
 *
 * 只锁三件事：
 *   · /thinking 必须带合法档位
 *   · 不认识的行首 / 不进模型
 *   · 流式中的普通文字改走 steer，不新开一轮
 *
 * 技能名例外：无参数的 /技能名 仍是给模型的文本。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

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

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-slash-"));
const out = path.join(tmpDir, "slash.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/slash-commands.ts"),
  "--format=esm",
  "--platform=node",
  "--bundle",
  `--outfile=${out}`,
], { stdio: "pipe" });

const { classifySlash, classifyOutgoing, THINKING_LEVELS } = await import(pathToFileURL(out).href);

check("普通文字是发送", () => {
  assert.equal(classifySlash("帮我看一下").kind, "send");
  assert.equal(classifySlash("  不是命令").kind, "send");
});

check("空斜杠不发给模型", () => {
  assert.equal(classifySlash("/").kind, "reject");
  assert.equal(classifySlash("   /   ").kind, "reject");
});

check("/compact 无参数才执行", () => {
  assert.equal(classifySlash("/compact").kind, "compact");
  assert.equal(classifySlash("/compact 现在").kind, "reject");
});

check("/undo 无参数才执行", () => {
  assert.equal(classifySlash("/undo").kind, "undo");
  assert.equal(classifySlash("/undo 上次").kind, "reject");
});

check("/thinking 必须是 SDK 的七个档位之一", () => {
  for (const level of THINKING_LEVELS) {
    const action = classifySlash(`/thinking ${level}`);
    assert.equal(action.kind, "thinking");
    assert.equal(action.level, level);
  }
  assert.equal(classifySlash("/thinking").kind, "reject");
  assert.equal(classifySlash("/thinking ultra").kind, "reject");
  assert.equal(classifySlash("/thinking low extra").kind, "reject");
});

check("不认识的命令不发给模型", () => {
  for (const text of ["/login", "/share", "/quit", "/tree", "/model gpt"]) {
    assert.equal(classifySlash(text).kind, "reject", text);
  }
});

check("无参数技能名仍发给模型", () => {
  const opts = { skillNames: ["review"] };
  assert.equal(classifySlash("/review", opts).kind, "send");
  assert.equal(classifySlash("/review 这段", opts).kind, "reject");
  assert.equal(classifySlash("/unknown", opts).kind, "reject");
});

check("流式中普通文字改为插话", () => {
  assert.equal(classifyOutgoing("补一句", true).kind, "steer");
  assert.equal(classifyOutgoing("补一句", false).kind, "send");
});

check("流式中斜杠命令不插话", () => {
  assert.equal(classifyOutgoing("/compact", true).kind, "compact");
  assert.equal(classifyOutgoing("/undo", true).kind, "undo");
  assert.equal(classifyOutgoing("/thinking high", true).kind, "thinking");
  assert.equal(classifyOutgoing("/login", true).kind, "reject");
});

check("空白在流式中也不插话", () => {
  assert.equal(classifyOutgoing("   ", true).kind, "send");
});

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n斜杠命令门禁通过");
