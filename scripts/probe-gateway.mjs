/**
 * 探测本地模型网关支持哪些模型。
 *
 * key 从 .env.local 读取，不接受命令行参数 —— 避免 key 出现在进程列表
 * 和 shell history 里。
 */
import * as fs from "node:fs";
import * as path from "node:path";

const envPath = path.resolve(".env.local");
const env = Object.fromEntries(
  fs
    .readFileSync(envPath, "utf-8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
);

const base = env.CEREBRO_LLM_BASE_URL.replace(/\/$/, "");
const key = env.CEREBRO_LLM_API_KEY;
if (!base || !key) {
  console.error("缺 CEREBRO_LLM_BASE_URL / CEREBRO_LLM_API_KEY");
  process.exit(1);
}

const res = await fetch(`${base}/models`, {
  headers: { Authorization: `Bearer ${key}` },
});
console.log("HTTP", res.status);
const text = await res.text();
try {
  const j = JSON.parse(text);
  const ids = (j.data ?? j.models ?? []).map((m) => m.id ?? m.name);
  console.log("模型数:", ids.length);
  console.log(ids.join("\n"));
} catch {
  console.log(text.slice(0, 800));
}
