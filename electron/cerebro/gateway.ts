/**
 * 本地模型网关（OpenAI 兼容）的 provider 配置。
 *
 * ## 为什么单独一个文件
 *
 * 凭据与 provider 描述是**运行期配置**，不是代码。把它们写死在 pi-runtime.ts 里
 * 会导致：换网关要改代码、key 混进 git、不同租户无法用不同网关。
 *
 * ## 凭据来源（按优先级）
 *
 *   1. 进程环境变量 CEREBRO_LLM_BASE_URL / CEREBRO_LLM_API_KEY
 *   2. 项目根目录 .env.local（已在 .gitignore 排除）
 *
 * 二者都没有时返回 null —— 调用方必须把"没有模型"当显式状态处理，
 * 不能静默回落到某个默认模型（那样用户会以为在用自己选的模型）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface GatewayConfig {
  /** OpenAI 兼容 base（不含 /chat/completions）。 */
  baseUrl: string;
  apiKey: string;
  /** 默认模型 id。 */
  model: string;
  /** Provider 在 Pi 里的标识。 */
  providerId: string;
}

/** 解析 .env.local（极简实现，不引依赖：只要 KEY=VALUE + # 注释）。 */
function readEnvLocal(root: string): Record<string, string> {
  const p = path.join(root, ".env.local");
  if (!fs.existsSync(p)) return {};
  const out: Record<string, string> = {};
  for (const raw of fs.readFileSync(p, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * 读取网关配置。返回 null 表示未配置 —— 这是合法状态（用户可能用 Pi 自带 provider）。
 */
export function resolveGateway(root: string): GatewayConfig | null {
  const fileEnv = readEnvLocal(root);

  /**
   * 必须把 .env.local 的键值**写回 process.env**。
   *
   * 原因：config/models.json 里 apiKey 写的是 `"$CEREBRO_LLM_API_KEY"`，
   * 这个引用由 Pi SDK 自己从 `process.env` 解析，它不认识我们的 .env.local。
   *
   * 不写回去的后果非常隐蔽：provider 照样注册成功、凭据解析返回空、
   * 请求照样发出去（被网关以 400001 拒绝），而 **compat 设置一并失效** ——
   * 因为 provider 组合时走的是"缺少凭据"的降级路径，`supportsDeveloperRole:
   * false` 被绕过，于是 Pi 继续发 `role: "developer"`，网关拒收。
   *
   * 我在这上面绕了很久：同一份 models.json 在纯 Node 脚本里能跑通（那里
   * 手动赋了 process.env），在 Electron 里不行，差异就在这里。
   *
   * 只补缺失的键，不覆盖进程已有值（显式传入的环境变量优先级更高）。
   */
  for (const [k, v] of Object.entries(fileEnv)) {
    if (!process.env[k]) process.env[k] = v;
  }

  const baseUrl = (process.env.CEREBRO_LLM_BASE_URL || fileEnv.CEREBRO_LLM_BASE_URL || "").trim();
  const apiKey = (process.env.CEREBRO_LLM_API_KEY || fileEnv.CEREBRO_LLM_API_KEY || "").trim();

  if (!baseUrl || !apiKey) return null;

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model: (process.env.CEREBRO_LLM_MODEL || fileEnv.CEREBRO_LLM_MODEL || "deepseek-v4-flash").trim(),
    providerId: (process.env.CEREBRO_LLM_PROVIDER_ID || fileEnv.CEREBRO_LLM_PROVIDER_ID || "baizhi").trim(),
  };
}
