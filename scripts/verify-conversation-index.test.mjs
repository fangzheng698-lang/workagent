/**
 * 会话标题索引 —— 单测。
 *
 * ## 这份测试防的是什么
 *
 * 缓存最危险的失效方式不是"没命中"（只是慢），是**该失效时没失效**：
 * 用户在对话里多说一句，标题停在旧值上，而且看不出哪里不对。
 *
 * 同时钉住一条**设计边界**：preview 必须每次实时算，不进缓存。
 * 第一版把 preview 也缓存了，实测冷 10ms/热 9ms 差异在噪声里 ——
 * 因为它每条消息都在失效。这条边界必须被断言住，否则以后有人
 * "顺手把 preview 也加进表里"，性能会悄悄退化且没人发现。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ConversationTitleIndex,
  fingerprintOf,
  readWithTitleIndex,
} from "../electron/core/conversation-index.ts";

function tmpConv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-convidx-"));
  const sessions = path.join(dir, ".cerebro", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  return { dir, sessions };
}

function writeSession(sessions, name, content) {
  fs.writeFileSync(path.join(sessions, name), content, "utf-8");
}

test("未变化时命中缓存，不重算标题", () => {
  const { dir, sessions } = tmpConv();
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  let titleCalls = 0;
  const getTitle = () => {
    titleCalls++;
    return { title: "标题A", titleCustom: false };
  };
  const r1 = readWithTitleIndex(idx, dir, getTitle, () => "预览");
  const r2 = readWithTitleIndex(idx, dir, getTitle, () => "预览");
  assert.equal(titleCalls, 1, "第二次必须命中缓存，不再算标题");
  assert.deepEqual(r1, r2);
  idx.close();
});

test("preview 每次都实时算，绝不进缓存", () => {
  const { dir, sessions } = tmpConv();
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  let previewCalls = 0;
  const getPreview = () => {
    previewCalls++;
    return `预览${previewCalls}`;
  };
  const r1 = readWithTitleIndex(idx, dir, () => ({ title: "T", titleCustom: false }), getPreview);
  const r2 = readWithTitleIndex(idx, dir, () => ({ title: "T", titleCustom: false }), getPreview);
  assert.equal(previewCalls, 2, "preview 每次都必须重算（这是刻意不缓存的）");
  assert.equal(r1.preview, "预览1");
  assert.equal(r2.preview, "预览2", "preview 必须反映最新值，不能是缓存值");
  idx.close();
});

test("session 追加内容后标题失效（size 变）", () => {
  const { dir, sessions } = tmpConv();
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  let calls = 0;
  const getTitle = () => {
    calls++;
    return { title: `t${calls}`, titleCustom: false };
  };
  readWithTitleIndex(idx, dir, getTitle, () => "");
  /* 追加一行——目录 mtime 不变，但文件 size 变 */
  fs.appendFileSync(path.join(sessions, "a.jsonl"), '{"role":"assistant"}\n');
  const after = readWithTitleIndex(idx, dir, getTitle, () => "");
  assert.equal(calls, 2, "追加后必须重算");
  assert.equal(after.title, "t2");
  idx.close();
});

test("同毫秒追加也能失效（size 兜住 mtime 精度）", () => {
  const { dir, sessions } = tmpConv();
  const fp = path.join(sessions, "a.jsonl");
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const before = fingerprintOf(dir);
  /* 同一毫秒内追加：mtime 可能不变，size 必变 */
  fs.appendFileSync(fp, "x");
  const after = fingerprintOf(dir);
  assert.notEqual(before, after, "size 变化必须让指纹变，否则同毫秒追加会漏失效");
});

test("出现新 session 文件后失效", () => {
  const { dir, sessions } = tmpConv();
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  let calls = 0;
  const getTitle = () => {
    calls++;
    return { title: `t${calls}`, titleCustom: false };
  };
  readWithTitleIndex(idx, dir, getTitle, () => "");
  writeSession(sessions, "b.jsonl", '{"role":"user"}\n');
  readWithTitleIndex(idx, dir, getTitle, () => "");
  assert.equal(calls, 2, "新文件必须让缓存失效");
  idx.close();
});

test("自定义标题 title.txt 变化后失效（文件名必须与读取侧一致）", () => {
  const { dir, sessions } = tmpConv();
  writeSession(sessions, "a.jsonl", '{"role":"user"}\n');
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  /*
   * computeTitle 每次都读 title.txt —— 这样"是否重算"就等于"是否看到新名字"。
   * 用固定返回值会让断言失真：缓存失效与否都返回同一个 't2'，测不出差别。
   */
  const computeTitle = () => {
    let custom = "";
    try {
      custom = fs.readFileSync(path.join(dir, ".cerebro", "title.txt"), "utf-8").trim();
    } catch {
      /* 没有改名文件 */
    }
    return { title: custom || "扫出来的标题", titleCustom: Boolean(custom) };
  };

  const first = readWithTitleIndex(idx, dir, computeTitle, () => "");
  assert.equal(first.title, "扫出来的标题", "第一次应扫出原始标题");

  /*
   * 关键：写 title.txt（读取侧 readCustomTitle 读的就是它）。
   * 第一版指纹判的是 title.json，于是改名后缓存永不失效 ——
   * 症状是"用户改了名字，侧栏还是旧标题"。
   */
  fs.writeFileSync(path.join(dir, ".cerebro", "title.txt"), "用户起的名字", "utf-8");
  const second = readWithTitleIndex(idx, dir, computeTitle, () => "");
  assert.equal(second.title, "用户起的名字", "title.txt 变化必须让缓存失效并重读");
  assert.equal(second.titleCustom, true);
  idx.close();
});

test("目录不可读时不算指纹，也不写库", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-convidx-"));
  assert.equal(fingerprintOf(dir), null, "没有 sessions 目录应返回 null");

  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  let calls = 0;
  const getTitle = () => {
    calls++;
    return { title: "t", titleCustom: false };
  };
  readWithTitleIndex(idx, dir, getTitle, () => "");
  readWithTitleIndex(idx, dir, getTitle, () => "");
  assert.equal(calls, 2, "无法计算指纹时必须每次都实时算，不能靠缓存");
  idx.close();
});

test("索引为 null 时退化为实时计算（初始化失败不报错）", () => {
  const { dir } = tmpConv();
  let calls = 0;
  const r = readWithTitleIndex(
    null,
    dir,
    () => {
      calls++;
      return { title: "t", titleCustom: false };
    },
    () => "p",
  );
  assert.equal(calls, 1);
  assert.equal(r.title, "t");
  assert.equal(r.preview, "p");
});

test("pruneMissing 只删已消失的会话", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-convidx-"));
  const a = path.join(root, "a");
  const b = path.join(root, "b");
  for (const d of [a, b]) {
    fs.mkdirSync(path.join(d, ".cerebro", "sessions"), { recursive: true });
    writeSession(path.join(d, ".cerebro", "sessions"), "s.jsonl", "{}\n");
  }
  const idx = new ConversationTitleIndex(path.join(root, "idx.db"));
  readWithTitleIndex(idx, a, () => ({ title: "A", titleCustom: false }), () => "");
  readWithTitleIndex(idx, b, () => ({ title: "B", titleCustom: false }), () => "");

  idx.pruneMissing(new Set([a]));
  assert.equal(idx.get(a, fingerprintOf(a) ?? "")?.title, "A", "存活会话不能被误删");
  assert.equal(idx.get(b, fingerprintOf(b) ?? ""), null, "已删除的会话不应留在库里");
  idx.close();
});

test("get 遇到指纹不符返回 null（不是旧值）", () => {
  const { dir } = tmpConv();
  const idx = new ConversationTitleIndex(path.join(dir, "idx.db"));
  idx.put(dir, "fp-1", { title: "旧", titleCustom: false });
  assert.equal(idx.get(dir, "fp-2"), null, "指纹不符必须当未命中");
  assert.equal(idx.get(dir, "fp-1")?.title, "旧");
  idx.close();
});

test("旧版 conv_texts 表被清理（升级不留脏数据）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-convidx-"));
  const dbFile = path.join(dir, "idx.db");
  /* 造一个第一版的表 */
  const old = new DatabaseSync(dbFile);
  old.exec(`CREATE TABLE conv_texts (conv_dir TEXT PRIMARY KEY, preview TEXT);
            INSERT INTO conv_texts VALUES ('/x', '旧预览');`);
  old.close();

  const idx = new ConversationTitleIndex(dbFile);
  idx.close();
  const verify = new DatabaseSync(dbFile);
  const rows = verify
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conv_texts'")
    .all();
  assert.equal(rows.length, 0, "旧表必须被删掉，否则旧 preview 会被误当成现值");
  verify.close();
});
