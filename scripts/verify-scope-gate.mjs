/**
 * 范围闸接线门禁 —— 源码级断言（第 1 步骨架）。
 *
 * ## 为什么单测不够
 *
 * scope-gate.test.mjs 把 decideScope 的裁决钉死了。这里要证明的是**另一件事**：
 * 范围闸真的接进了准入链路，且顺序正确（插在硬底线之后、规则之前）。
 * 顺序错在哪都会出问题：
 *   · 排在硬底线之前 → 授权范围能盖过 cmd-sudo deny（越权）
 *   · 排在规则之后   → 四档已放行，范围闸形同虚设
 * 这两种错纯函数测试发现不了，必须走源码接线 + 真实链路。
 *
 * ## 阶段：第 1 步（骨架）
 *
 * 接线尚未实现，本门禁现在是**预期红灯**。每个 check 失败都对应第 3/4 步
 * 要做的一个具体改动点，不是空断言。
 *
 * 源码级断言先 stripComments 再正则——注释/字符串里的同名符号会让断言恒真
 * （AGENTS.md §4 已踩坑）。
 */
import * as fs from "node:fs";

const strip = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

const read = (p) => strip(fs.readFileSync(p, "utf8"));

const settings = read("electron/core/settings-store.ts");
const security = read("electron/core/security-center.ts");
const runtime = read("electron/pi-runtime.ts");
const journal = read("electron/core/context-journal.ts");

let fails = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

/* ── 第 3 步：settings-store + gateSecurityCall ── */
check("Settings 接口含 engagement 字段", /engagement\??\s*:/.test(settings));
check(
  "DEFAULT_SETTINGS 有 engagement 默认值",
  /engagement\s*:\s*\{/.test(settings),
);
check(
  "gateSecurityCall 前置范围闸（scope + decideScope）",
  /deps\.scope\s*\(/.test(security) && /decideScope\s*\(/.test(security),
);
check(
  "范围闸拦截写审计且 kind 为范围闸",
  /kind\s*:\s*["']范围闸["']/.test(security),
);
/* scope 是可选函数依赖：实际写法 `scope?: () => Scope | null`，
 * 不是 `scope(): X`——正则要认可选签名，否则门禁假红。 */
check(
  "SecurityGateDeps 有 scope() 依赖",
  /scope\??\s*:\s*\(\)\s*=>/.test(security),
);

/* ── 第 4 步：pi-runtime + journal ── */
check(
  "buildSystemPrompt 拼装 engagement-scope 块",
  /cerebro-engagement-scope/.test(runtime),
);
check(
  "JOURNAL_BLOCK_NAMES 含 scope 条目",
  /scope\s*:\s*["']engagement-scope["']/.test(journal),
);
check(
  "appendInjectionEntry 记录 scope 块",
  /JOURNAL_BLOCK_NAMES\.scope/.test(runtime),
);
/* 类型依赖有了不代表调用方真的接了：securityGateDeps 是 runtime 侧
 * 唯一的依赖装配点，漏传 scope 则范围闸在真实会话里永远不生效。 */
check(
  "securityGateDeps 把 scope() 传给安全闸",
  /scope\s*:\s*\(\)\s*=>\s*this\.currentScope\s*\(/.test(runtime),
);
check(
  "主进程把 settings.engagement 经 opts 传入 runtime",
  /engagement\s*:\s*settings\.engagement/.test(read("electron/main.ts")),
);

/* ── 顺序：范围闸插在硬底线之后、命令规则之前 ── */
const gateBody = security.slice(
  security.indexOf("export async function gateSecurityCall"),
  security.indexOf("export async function gateSecurityCall") + 4000,
);
const scopePos = gateBody.indexOf("decideScope");
const cmdRulePos = gateBody.indexOf("decideCommand");
check(
  "范围闸在命令规则之前裁决（硬底线由 decideCommand 内部先判 deny）",
  scopePos >= 0 && cmdRulePos >= 0 && scopePos < cmdRulePos,
  `scope@${scopePos} cmdRule@${cmdRulePos}`,
);

console.log("");
if (fails === 0) console.log("范围闸接线门禁通过");
else console.log(`${fails} 项未接线（第 1 步骨架预期红灯，第 3/4 步转绿）`);
/* 严格退出码：红灯就该报红。骨架阶段 exit 1 是正确状态，第 3/4 步接线后自然转绿。
 * 不用软退出——那会埋下"转绿后忘记改回严格模式"的假门禁陷阱。 */
process.exit(fails === 0 ? 0 : 1);
