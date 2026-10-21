/** 定位：是请求体体积、工具数量，还是消息结构导致网关拒收 */
import * as fs from "node:fs";
import * as path from "node:path";

const env = Object.fromEntries(
  fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")
    .filter(l => l.trim() && !l.trim().startsWith("#"))
    .map(l => { const i = l.indexOf("="); return [l.slice(0,i).trim(), l.slice(i+1).trim()]; }));
const base = env.CEREBRO_LLM_BASE_URL.replace(/\/$/, "");
const key = env.CEREBRO_LLM_API_KEY;

const real = JSON.parse(fs.readFileSync("/tmp/cerebro-provider-request.json", "utf-8"));

async function send(label, body) {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const t = await res.text();
  let hint = "";
  if (res.status !== 200) {
    try { hint = (JSON.parse(t).message_zh ?? "").slice(0, 60); } catch { hint = t.slice(0, 60); }
  }
  console.log(`${res.status === 200 ? "✅" : "❌"} ${label.padEnd(34)} ${res.status}  ${hint}`);
  return res.status === 200;
}

// 基线：真实请求体，只把 developer 改成 system
const fixed = JSON.parse(JSON.stringify(real));
fixed.messages[0].role = "system";
await send("真实体 + system（应为通）", fixed);

// 逐步剥离
const noTools = { ...fixed, tools: undefined };
await send("去掉 tools", noTools);

const noOpts = { ...fixed };
delete noOpts.stream_options; delete noOpts.store; delete noOpts.reasoning_effort; delete noOpts.max_completion_tokens;
noOpts.max_tokens = 512;
await send("去掉 stream_options/store/reasoning", noOpts);

// 短 system + 真实 tools
const shortSys = JSON.parse(JSON.stringify(fixed));
shortSys.messages[0].content = "你是助手";
await send("短 system + 真实 tools", shortSys);

// 长 system（截断到 40000 字符）+ 无 tools
const longNoTools = JSON.parse(JSON.stringify(fixed));
longNoTools.tools = undefined;
await send("长 system(39k) 无 tools", longNoTools);

// 体积二分：把 system 截到不同长度
for (const n of [2000, 8000, 16000, 24000, 32000, 39000]) {
  const b = JSON.parse(JSON.stringify(fixed));
  b.messages[0].content = fixed.messages[0].content.slice(0, n);
  b.tools = undefined;
  await send(`system=${n} 无 tools`, b);
}
