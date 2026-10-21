/**
 * 字段级对照实验：找出网关拒收的字段。
 *
 * 背景：Pi 发出的请求体含 developer 角色、store、stream_options、
 * max_completion_tokens、reasoning_effort，网关回 400001
 * "the request was rejected by an internal MaaS component"。
 * 裸请求（只有 model/messages/max_tokens）是通的。
 *
 * 做法：从一个已知能通的基线开始，逐项加上 Pi 的字段，
 * 看哪一项一加就炸。不猜，用结果说话。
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
const model = "deepseek-v4-flash";

const messages = [{ role: "user", content: "只回两个字：收到" }];

async function probe(label, patch) {
  const body = {
    model,
    messages,
    max_tokens: 200,
    ...patch,
  };
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let hint = "";
  if (res.status !== 200) {
    try {
      const j = JSON.parse(text);
      hint = (j.message ?? "").slice(0, 110).replace(/\n/g, " ");
    } catch {
      hint = text.slice(0, 110);
    }
  }
  const ok = res.status === 200;
  console.log(`${ok ? "✅" : "❌"} ${label.padEnd(28)} ${res.status}  ${hint}`);
  return ok;
}

console.log("基线（裸请求）");
await probe("baseline", {});

console.log("\n逐个加 Pi 的字段");
await probe("+stream", { stream: true });
await probe("+stream_options", { stream: true, stream_options: { include_usage: true } });
await probe("+store:true", { store: true });
await probe("+reasoning_effort", { reasoning_effort: "medium" });
await probe("+max_completion_tokens", { max_completion_tokens: 200 });
await probe("+developer 角色", {
  messages: [{ role: "developer", content: "你是助手" }, ...messages],
});
await probe("+tools", {
  messages,
  tools: [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ],
});

console.log("\n组合：Pi 的完整非流式形态");
await probe("Pi 全字段（不改）", {
  messages: [{ role: "developer", content: "你是助手" }, ...messages],
  store: true,
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 200,
  reasoning_effort: "medium",
  tools: [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ],
  stream: true,
});
