/**
 * 右侧产出目录对齐：会话外路径必须能从工具记录里提出来，
 * 且不能把会话目录自己、或系统保护路径当成「这次对话打开的外部文件」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { externalRoots, externalTouchedPaths, touchedPaths } from "../src/session-files.ts";

const ws = "/Users/qz/CerebroWorkspace/local/_projects/demo/_conversations/task-1";

test("会话目录内的写入仍只进相对列表", () => {
  const sources = [{
    tool: "write",
    arg: JSON.stringify({ path: `${ws}/notes.md` }),
  }];
  assert.deepEqual(touchedPaths(sources, ws), ["notes.md"]);
  assert.deepEqual(externalTouchedPaths(sources, ws), []);
});

test("审批后打开的桌面仓库路径进外部列表", () => {
  const desktop = "/Users/qz/Desktop/智能体平台项目";
  const sources = [{
    tool: "read",
    arg: JSON.stringify({ path: `${desktop}/README.md` }),
    result: `已读取 ${desktop}/README.md`,
  }];
  assert.deepEqual(externalTouchedPaths(sources, ws), [
    `${desktop}/README.md`,
  ]);
  assert.deepEqual(touchedPaths(sources, ws), []);
});

test("open 命令里的桌面目录单独成一行", () => {
  const sources = [{
    tool: "bash",
    arg: "open \"/Users/qz/Desktop/芯微微投标/\" && echo opened",
  }];
  const found = externalTouchedPaths(sources, ws);
  assert.deepEqual(externalRoots(found), ["/Users/qz/Desktop/芯微微投标"]);
});

test("最终交付文件的文件夹压过更短的父目录和工具路径", () => {
  const folder = "/Users/qz/Desktop/芯微微投标";
  const file = `${folder}/互联网网络安全防护能力检测及处置服务_技术投标方案_重庆九方科技.docx`;
  const sources = [
    { tool: "bash", arg: `open "${folder}/" && echo opened` },
    { tool: "bash", arg: "cd /tmp/xlw && python3 /Users/qz/.pi/agent/bin/pandoc" },
    { tool: "bash", arg: `/Users/qz/Library/Python/3.14/bin/pdftotext ${file}` },
    { tool: "assistant", text: `已打开 ${folder}/，交付文件是 ${file}` },
  ];
  assert.deepEqual(externalRoots(externalTouchedPaths(sources, ws)), [folder]);
});

test("系统保护路径不进外部列表", () => {
  const sources = [{
    tool: "read",
    arg: "/etc/passwd /var/log/system.log /private/etc/hosts",
  }];
  assert.deepEqual(externalTouchedPaths(sources, ws), []);
});
