/**
 * 验证网关的 OpenAI 兼容协议：普通对话 + tool calling。
 *
 * tool calling 是必测项 —— Pi 的全部能力建立在它之上。
 * 如果网关在这上面有偏差（字段名、流式格式），Pi 会静默退化成"不说话"。
 */
import * as fs from "node:fs";
import * as path from "node:path";

const env = Object.fromEntries(
  fs
    .readFileSync(path.resolve(".env.local"), "utf-8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
);
const base = env.CEREBRO_LLM_BASE_URL.replace(/\/$/, "");
const key = env.CEREBRO_LLM_API_KEY;

const model = process.argv[2] || "deepseek-v4-flash";

async function call(body, label) {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log(`\n── ${label} ── HTTP ${res.status}`);
  if (res.status !== 200) {
    console.log(text.slice(0, 400));
    return null;
  }
  return JSON.parse(text);
}

// ① 普通对话
const r1 = await call(
  { model, messages: [{ role: "user", content: "只回两个字：收到" }], max_tokens: 400 },
  "普通对话",
);
console.log("内容:", JSON.stringify(r1?.choices?.[0]?.message?.content));
console.log("finish_reason:", r1?.choices?.[0]?.finish_reason);
console.log("usage:", JSON.stringify(r1?.usage));

// ② tool calling
const r2 = await call(
  {
    model,
    max_tokens: 200,
    messages: [{ role: "user", content: "用工具读一下 /tmp/x.txt" }],
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "读取文件",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ],
    tool_choice: "auto",
  },
  "tool calling",
);
const tc = r2?.choices?.[0]?.message?.tool_calls;
console.log("tool_calls:", JSON.stringify(tc)?.slice(0, 300));

// ③ 流式
process.stdout.write("\n── 流式 ── ");
const res3 = await fetch(`${base}/chat/completions`, {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "数到三" }],
    max_tokens: 400,
    stream: true,
  }),
});
console.log(`HTTP ${res3.status}`);
const raw = await res3.text();
const chunks = raw.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"));
console.log("流片段数:", chunks.length);
try {
  const d = JSON.parse(chunks[0].slice(6));
  console.log("首个 delta:", JSON.stringify(d.choices?.[0]?.delta)?.slice(0, 160));
} catch (e) {
  console.log("首片段解析失败:", chunks[0]?.slice(0, 120));
}
