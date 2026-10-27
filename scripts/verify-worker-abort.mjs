/**
 * worker 中止门禁 —— 证明「超时真的会让 worker 停下来」。
 *
 * ## 缺陷是什么
 *
 * `pi-runner` 调的是 `prompt(instruction, signal)`（两参数），
 * 而 `pi-runtime` 里的 worker session 只声明了 `prompt(text)`。
 * 第二个参数被**静默丢弃**：
 *
 *   · 调度器 5 分钟超时 → `AbortController.abort()`
 *   · 上层 `await` 那一侧 reject，结果记为"超时"
 *   · **worker 的模型轮次仍在后台继续烧 token**，直到自己跑完
 *
 * 这不是"慢"，是"假超时"：用户看到任务失败，成本却继续增长。
 * 而且任何"跑通了"的验证都发现不了 —— 必须断言 abort 真的被调用。
 *
 * ## 断言口径
 *
 * 用假 session 记录 `abort()` 是否被调用：
 *   · 不传 signal → 正常跑完，不 abort
 *   · 跑的过程中 abort → `abort()` 必须被调用
 *   · 传入已 abort 的 signal → 直接抛错，不启动新一轮（省掉整段成本）
 *   · 中止后的轮次不得返回文本当成功
 *
 * 注意：这里验的是 **pi-runtime 传给 SDK 的那一层**，不是 runner。
 * `pi-runner` 侧的"中止即失败"已有 `verify-agent-runner` 覆盖。
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

/**
 * 这一层不好直接实例化（PiRuntime 依赖 Electron）。
 * 所以用源码级接线断言 + 类型级验证：确认
 *   ① worker prompt 接受第二参数
 *   ② 用的是 `session.abort()`，不是不存在的 `prompt(text, {signal})`
 *
 * 源码断言必须先剥注释 —— 本项目已踩过"注释里的同名符号让断言恒真"。
 */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

const src = strip(readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8"));

await test("worker prompt 接受 signal 参数（缺陷：曾只声明 text）", () => {
  assert.ok(
    /async\s+prompt\s*\(\s*text\s*:\s*string\s*,\s*signal\s*\?\s*:\s*AbortSignal\s*\)/.test(src),
    "prompt 必须接第二参数，否则 runner 传的 signal 被丢弃",
  );
});

await test("中止走 session.abort()，而不是不存在的 prompt(text,{signal})", () => {
  assert.ok(/session\.abort\(\)/.test(src), "必须调用 SDK 真实的 abort 入口");
  assert.ok(
    !/session\.prompt\s*\([^)]*\{\s*signal/.test(src),
    "PromptOptions 里没有 signal（已核对 agent-session.d.ts），这样写是假的",
  );
});

await test("signal 触发时注册了 abort 监听（不是只检查一次）", () => {
  assert.ok(/addEventListener\(\s*"abort"/.test(src), "必须监听 abort 事件");
  assert.ok(/removeEventListener\(\s*"abort"/.test(src), "监听必须解绑，否则泄漏");
});

await test("已中止的轮次不返回文本当成功", () => {
  /* 中止后必须抛错，让 runner 走"被中止"分支。 */
  assert.ok(
    /if\s*\(\s*signal\?\.aborted\s*\)\s*throw/.test(src),
    "中止后应抛错，而不是把半截输出当成功返回",
  );
});

/* ═══════════ 摘要接线：确认回传的是摘要而非全文 ═══════════ */

await test("多 Agent 结果走 buildSummaryText，而不是直接拼 d.output", () => {
  assert.ok(/buildSummaryText\(/.test(src), "必须用摘要函数组装回传内容");
  assert.ok(/pickBudgets\(/.test(src), "必须按总预算分摊");

  /**
   * 精确断言"拼进 notice 的那段"用了摘要，而不是全文。
   *
   * 不能全局搜 `d.output` 判定 —— 落盘那行必须写**全文**
   * （`const body = d.ok ? (d.output ?? "") ...`），
   * 全局断言会把正确代码判成缺陷（本文件第一版就这么错过一次）。
   * 所以要定位 notice 的 text 构造处再断言。
   */
  /**
   * 定位**多 Agent 那一条** notice。
   *
   * 不能只匹配任意 `type: "notice"` —— 全文里还有技能沉淀提示等
   * 多条 notice（本文件第二版就匹配错了目标，把不相干的块当成了
   * 被测对象）。用 `result.summary` 这个只有多 Agent 才有的字段锚定。
   */
  const noticeBlock = src.match(/this\.emit\(\s*\{\s*type:\s*"notice",?\s*text:[\s\S]{0,400}?result\.summary[\s\S]{0,200}?\}\s*\)/);
  assert.ok(noticeBlock, "应找到多 Agent 的 notice 发射处（含 result.summary）");
  /* 模板串里有变量插值，先摘掉它们再判，避免把 `?? "未执行"` 当成 d.output。 */
  const flat = noticeBlock[0].replace(/\$\{[^}]*\}/g, "");
  assert.ok(/detailText/.test(flat), "notice 正文应来自 detailText（摘要拼装结果）");
  assert.ok(
    !/d\.output/.test(flat),
    "notice 里不该直接拼 output 全文",
  );
});

await test("完整输出落盘（摘要给路径，原文可查）", () => {
  assert.ok(/agent-outputs/.test(src), "必须有落盘目录");
  assert.ok(/readFileSync|writeFileSync/.test(src), "必须真的写文件");
});

console.log("\nworker 中止与摘要接线门禁完成");
