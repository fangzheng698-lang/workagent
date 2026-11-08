/**
 * 审批规则的持久化仓库 —— 只做「读写一份 JSON + 解析」，判定逻辑在
 * `approval-rules.ts`（纯函数，单独可测）。
 *
 * ## 为什么规则要落盘、而会话策略不落盘
 *
 * 两者语义不同：
 *
 *   · 四档策略（read/write/exec/external）是**本次会话的自治度**。
 *     它随会话走，用户切档位是在表达"这一轮我想多管/少管"。
 *   · 规则（`Bash(git push:*)` deny）是**用户的长期偏好**。
 *     没人愿意每个会话重新写一遍"git push 必须拦"。
 *
 * 混在一起会让语义拧掉：把规则塞进会话策略，切档位就会连带清掉规则。
 *
 * ## 文件位置
 *
 *   <userData>/policy-rules.json
 *
 * 放在 userData 根而不是租户目录下：审批偏好属于这台机器上的人，
 * 不随租户切换。但**规则里的路径模式是相对工作区的**，所以同一份规则
 * 在不同租户下匹配到的实际文件不同 —— 这是有意的：
 * 用户写 `read(./.env)` 想表达的是"当前项目里的 .env"，不是绝对路径。
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseRules, type ParsedRule } from "./approval-rules.js";

export const RULES_FILENAME = "policy-rules.json";

/** 规则文件路径（userData 未配置时返回 null）。 */
export function rulesPath(userDataDir: string | undefined): string | null {
  if (!userDataDir) return null;
  return path.join(userDataDir, RULES_FILENAME);
}

/**
 * 默认规则文件的内容。
 *
 * 只在文件**不存在**时写入。为什么给一份非空的默认值：空文件让人不知道
 * 怎么写，而给它一个可直接改的样板（且有实际作用）比写文档有效得多。
 *
 * 默认内容是**保守**的：只拦几条公认危险、且用户几乎不会在正常开发中
 * 想要的操作。给太多默认 deny 会让 agent 一上手就处处被拦，用户的第一
 * 反应是整体关掉规则 —— 那比没有默认更糟。
 */
export const DEFAULT_RULES_FILE = `{
  "_comment": "审批规则。命中即生效，优先级 deny > ask > allow。示例见下方，可自由增删。",
  "_syntax": "工具名(模式)：bash(git push:*) 表前缀匹配；read(./.env) 表路径；write(src/**) 表 glob",
  "deny": [
    "bash(git push --force:*)",
    "bash(git push -f:*)",
    "read(./.env)",
    "read(./.env.local)"
  ],
  "ask": [],
  "allow": []
}
`;

/**
 * 读取规则。文件不存在时**不写**（由 `ensureRulesFile` 单独负责）。
 *
 * 任何读/解析失败都返回空规则 —— 规则文件坏了不该让 agent 无法启动，
 * 但更不能 fail-open 成"全部放行"。返回空 = 回落到四档策略，
 * 也就是用户原本的、我们已知安全的那套行为。
 */
export function loadRules(userDataDir: string | undefined): ParsedRule[] {
  const p = rulesPath(userDataDir);
  if (!p) return [];
  try {
    const raw = fs.readFileSync(p, "utf-8");
    return parseRules(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * 规则表版本 —— 规则文件原文的短哈希。
 *
 * ## 为什么要它
 *
 * Mandate 签发时记下这个版本，之后每次复核比对：文件被改过（哪怕只改了
 * 一条无关规则），旧授权不再自动续命，宁可重新问人。这是
 * "授权不随规则漂移"的实现点。
 *
 * 哈希的是**原文**而不是解析结果：解析会丢掉注释与非法条目，
 * 而用户改注释也是一次"我动过这个文件"的事实，值得让授权失效一次。
 * 文件不存在或读不了时返回固定值 —— 版本必须稳定，否则每次复核都
 * 会误判 policy_changed。
 */
export function rulesVersion(userDataDir: string | undefined): string {
  const p = rulesPath(userDataDir);
  if (!p) return "none";
  try {
    const raw = fs.readFileSync(p);
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  } catch {
    return "none";
  }
}

/**
 * 首次启动时铺一份带注释的样板。已存在则不动（绝不覆盖用户改动）。
 *
 * 返回是否真的创建了。
 */
export function ensureRulesFile(userDataDir: string | undefined): boolean {
  const p = rulesPath(userDataDir);
  if (!p) return false;
  try {
    if (fs.existsSync(p)) return false;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, DEFAULT_RULES_FILE, { encoding: "utf-8", flag: "wx" });
    return true;
  } catch {
    /* 写不了（只读盘/权限）不算错误：没有规则文件时行为等同空规则 */
    return false;
  }
}

/** 规则文件是否存在（UI 上决定"编辑规则"按钮是否可点）。 */
export function rulesFileExists(userDataDir: string | undefined): boolean {
  const p = rulesPath(userDataDir);
  return Boolean(p && fs.existsSync(p));
}
