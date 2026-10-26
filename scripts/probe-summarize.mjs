/**
 * 诊断：压缩摘要请求为什么失败。
 *
 * ## 背景（真实数据，2026-10-26）
 *
 * 本机 57 个租户 / 412 个会话里，压缩**成功 0 次、失败 30 次**。
 * trace 里只有 `? → ? tok`，没有任何错误信息（旧代码丢掉了）。
 *
 * 所以现在必须**直接发一次摘要请求**，把网关的原始响应抓下来。
 *
 * ## 为什么不用 SDK 的 generateSummary
 *
 * 那会走 `completeSimple` → 内部重试 → 最终抛一个包装过的错误，
 * 原始响应体（尤其是网关的 error.code / message）会丢掉。而这个网关的
 * 错误信息恰恰是最关键的线索（历史上有过 502 + 400001 "rejected by an
 * internal MaaS component"）。
 *
 * 这里手工构造一个**与 SDK 一致**的请求：
 *   · system = SUMMARIZATION_SYSTEM_PROMPT
 *   · messages = [user(待压缩对话文本)]
 *   · cacheRetention none → 不加 cache_control
 * 然后打印完整响应（状态码 + body），不做任何解释。
 *
 * 用法：node scripts/probe-summarize.mjs
 */
import * as fs from "node:fs";
import * as path from "node:path";

/* ── 1. 解析网关配置（与运行时同一套 .env.local） ── */

function loadEnvLocal() {
  const candidates = [process.cwd(), path.join(process.cwd(), "..")];
  for (const dir of candidates) {
    const p = path.join(dir, ".env.local");
    if (!fs.existsSync(p)) continue;
    const out = {};
    for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
    return { dir, env: out };
  }
  return null;
}

const found = loadEnvLocal();
if (!found) {
  console.error("未找到 .env.local —— 无法取得网关凭据");
  process.exit(1);
}

const env = { ...found.env, ...process.env };
const baseUrl =
  env.CEREBRO_LLM_BASE_URL?.trim() ||
  env.CEREBRO_GATEWAY_URL?.trim() ||
  "";
const apiKey = env.CEREBRO_LLM_API_KEY?.trim() || env.CEREBRO_GATEWAY_KEY?.trim() || "";
/* 与 gateway.ts 的默认值保持一致：未显式配置时 SDK 用的就是它 */
const model =
  env.CEREBRO_LLM_MODEL?.trim() ||
  env.CEREBRO_GATEWAY_MODEL?.trim() ||
  "deepseek-v4-flash";

console.log("配置来源:", found.dir);
console.log("baseUrl:", baseUrl ? `${baseUrl.slice(0, 40)}…` : "(空)");
console.log("model:", model || "(空)");
console.log("apiKey:", apiKey ? `${apiKey.slice(0, 6)}… (${apiKey.length} 字符)` : "(空)");

if (!baseUrl || !model) {
  console.log("\n网关未完整配置，本机运行时会走 Pi 自带 provider（不会出现 502）。");
  console.log("若你在 App 里遇到 502，说明 App 用的另一份凭据 —— 用 App 复现更可靠。");
  process.exit(0);
}

/* ── 2. 构造与 SDK 一致的摘要请求 ── */

/**
 * SDK 的 SUMMARIZATION_SYSTEM_PROMPT 原文较长，这里用等价的简短版本 ——
 * 目的是复现**协议层**问题（角色/字段/体积），不是复现摘要质量。
 * 若失败与内容有关，再用下面生成的大文本逐步逼近。
 */
const SYSTEM = "You are a conversation summarizer. Summarize the conversation into structured markdown.";

/** 造一段 6 万字符的对话文本（模拟真实待压缩历史）。 */
const conversationText = Array.from(
  { length: 600 },
  (_, i) =>
    `[turn ${i}] user: 请检查第 ${i} 个模块的实现是否正确，重点是错误处理与边界条件。\n` +
    `assistant: 已检查。第 ${i} 个模块在输入为空时未做校验，已补充早返回；` +
    `另外日志里缺少 trace id，已加上。`,
).join("\n\n");

const body = {
  model,
  messages: [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: `<conversation>\n${conversationText}\n</conversation>\n\nSummarize the above conversation.`,
    },
  ],
  stream: false,
  /* SDK 摘要请求带 cacheRetention:none，意味着不发 cache 相关字段 */
  max_tokens: 4096,
};

console.log(`\n待压缩文本长度: ${conversationText.length} 字符（≈${Math.ceil(conversationText.length / 4)} tok）`);
console.log(`请求体大小: ${JSON.stringify(body).length} 字符`);
console.log(`roles: ${body.messages.map((m) => m.role).join(", ")}`);

/* ── 3. 发出去，抓完整响应 ── */

const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
console.log(`\nPOST ${url}`);

let resp;
try {
  resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
} catch (e) {
  console.log(`\n❌ 请求没发出去（网络/超时）：${e.message}`);
  process.exit(2);
}

console.log(`\nHTTP ${resp.status} ${resp.statusText}`);
for (const [k, v] of resp.headers.entries()) {
  if (/content-type|request-id|x-|trace/i.test(k)) console.log(`  ${k}: ${v}`);
}

const text = await resp.text();
console.log(`\n响应体 (${text.length} 字符):`);
console.log(text.slice(0, 3000));

/* ── 4. 结论 ── */

console.log("\n" + "─".repeat(60));
if (resp.ok) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  const content = parsed?.choices?.[0]?.message?.content;
  console.log("✅ 摘要请求成功");
  console.log(`   content 长度: ${content?.length ?? 0}`);
  console.log(`   usage: ${JSON.stringify(parsed?.usage ?? null)}`);
  console.log("\n   说明：网关这条路是通的。App 里压缩失败另有原因");
  console.log("   （凭据不同 / 请求体不同 / SDK 侧参数不同）。下一步该 dump App 的真实请求体。");
} else {
  console.log("❌ 摘要请求失败");
  console.log("   这是压缩不可用的直接原因。上面的响应体是网关的原始回答。");
  if (resp.status === 502) {
    console.log("\n   502 通常表示网关内部转发失败。历史上本网关对 developer 角色");
    console.log("   返回 502 + 400001；但摘要请求只有 system + user，所以若是同一个");
    console.log("   502，触发条件与此不同 —— 看响应体里的具体字段。");
  }
}
