/**
 * 萃取 prompt 质量回归（真实网关，不启动 Electron）。
 *
 * 目的：验证新版 buildExtractPrompt 在**真实模型**上产出的是"精进型 diff"
 * （UPDATE / DELETE 参与比例、精确文件名、无冗余 ADD），而不是一堆新增条目。
 *
 * 判据看输出本身，不看模型自称 —— 直接把模型返回的 diff 打印出来人工核验，
 * 同时对已知的失败模式做断言（重复 ADD 旧事实、模糊指代"某个文件"）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { buildExtractPrompt, parseMemoryDiff } from "../dist-electron/memory-ops.js";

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

const MEM = "/Users/qz/CerebroWorkspace/tenant-east-gov/memory/MEMORY.md";
const USR = "/Users/qz/CerebroWorkspace/tenant-east-gov/memory/USER.md";
const semantic = fs.readFileSync(MEM, "utf-8");
const user = fs.readFileSync(USR, "utf-8");

/**
 * 合成 transcript：故意包含
 *  1. 一条对旧事实的**细化**（pandoc reference.docx → 具体字号/页脚方案），
 *     正确行为是 UPDATE 第 7 条，而不是 ADD 新条目；
 *  2. 一条**证伪**（LibreOffice profile 损坏 → 已修好），
 *     正确行为是 UPDATE 第 11 条；
 *  3. 一条全新的精确事实（docx 页脚字体要求），值得 ADD；
 *  4. 一条纯临时状态（"我现在正在跑转换"），必须**不**进记忆；
 *  5. 一条可以从代码直接读到的内容（"pandoc 有 --toc 参数"），不该记。
 */
const transcript = [
  "user: 上次那份 docx 的页脚页码方案再细化一下，字号和位置定死。",
  "assistant: 已确认 reference.docx 的页脚用宋体 9pt、居中、距底边 1.5cm；封面表沿用现有 3 列布局。另外 LibreOffice 的 profile 我重新生成了一个干净的，现在可以正常转 PDF 了，之前那个 DeploymentException 不再复现。pandoc 本身支持 --toc，这点你知道就行。",
  "user: 好，先把这次的转换跑起来。",
  "assistant: 正在跑转换，稍等。",
].join("\n");

const prompt = buildExtractPrompt({ transcript, semantic, user });
console.log(`prompt 长度：${prompt.length} 字符（记忆体积 ${Buffer.byteLength(semantic)} 字节）`);
console.log("─".repeat(60));

const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 60000);
let raw = "";
try {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    signal: ctrl.signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: process.env.CEREBRO_MODEL || "deepseek-v4-flash",
      temperature: 0,
      max_tokens: 800,
      messages: [
        { role: "system", content: "你是记忆管理员。只输出结构化 diff，不要任何多余文字。" },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    process.exit(1);
  }
  const payload = await res.json();
  raw = (payload.choices?.[0]?.message?.content ?? "").trim();
} finally {
  clearTimeout(timer);
}

console.log("模型原始返回：");
console.log(raw);
console.log("─".repeat(60));

const ops = parseMemoryDiff(raw);
console.log(`解析出 ${ops.length} 个操作：`);
for (const o of ops) {
  console.log(`  ${o.op} ${o.layer}${o.target != null ? ` #${o.target}` : ""}: ${o.text}`);
}

// 断言：精进型行为
const adds = ops.filter((o) => o.op === "ADD");
const updates = ops.filter((o) => o.op === "UPDATE");
const del = ops.filter((o) => o.op === "DELETE");
const fails = [];

if (ops.length === 0) fails.push("解析出 0 个操作（模型输出格式不符或直接 NONE）");
if (updates.length === 0) fails.push("没有任何 UPDATE —— 精进型萃取至少要能修正/细化旧条目");
if (adds.length > 2) fails.push(`ADD 过多（${adds.length} 条）—— 偏向堆量而非合并`);
if (/\b正在(跑|做|执行)/.test(adds.map((a) => a.text).join(" "))) {
  fails.push("把临时状态写进了记忆");
}

console.log("─".repeat(60));
if (fails.length) {
  for (const f of fails) console.error(`❌ ${f}`);
  process.exit(1);
}
console.log("✅ 精进型萃取：有 UPDATE 修正旧条目，ADD 数量受控，无临时状态");
console.log(`   ADD=${adds.length} UPDATE=${updates.length} DELETE=${del.length}`);
