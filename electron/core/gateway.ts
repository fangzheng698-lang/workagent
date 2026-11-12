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
 *   1. 设置页保存的覆盖（用户刚换的 key 必须立刻生效）
 *   2. 进程环境变量 CEREBRO_LLM_BASE_URL / CEREBRO_LLM_API_KEY
 *   3. 项目根目录 .env.local（已在 .gitignore 排除）
 *
 * 设置不能排在环境变量后面。桌面端启动时会把 .env.local 写进
 * process.env，旧 key 因此一直盖住界面里新保存的 key。
 *
 * 二者都没有时返回 null —— 调用方必须把"没有模型"当显式状态处理，
 * 不能静默回落到某个默认模型（那样用户会以为在用自己选的模型）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface GatewayConfig {
  /** 兼容接口的 base。OpenAI 不含 /chat/completions，Anthropic 不含 /messages。 */
  baseUrl: string;
  apiKey: string;
  /** 默认模型 id。 */
  model: string;
  /** Provider 在 Pi 里的标识。 */
  providerId: string;
  /** 缺省 OpenAI 兼容。旧设置没有这个字段时不能猜成 Anthropic。 */
  api?: "openai-completions" | "anthropic-messages";
}

/**
 * 解析 .env.local（极简实现，不引依赖：只要 KEY=VALUE + # 注释）。
 *
 * 导出是给凭据诊断用的：向导要在**不启动 runtime** 的情况下判断
 * ".env.local 里有没有配好"，所以需要直接读这个文件。
 * 判定逻辑不能靠 `resolveGateway` 的话就绕不出"必须建 runtime"的循环。
 */
export function readEnvLocal(root: string): Record<string, string> {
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
 *
 * @param override 界面"模型与凭据"写入的设置覆盖（settings-store 持久化）。
 *        优先级：override > 进程环境变量 > .env.local。
 *        这样用户在界面上改完重启 Runtime 即生效，不必手改 .env.local。
 *        注意 override 是**整体替换**某一项：baseUrl 覆盖不影响从 env 来的 apiKey，
 *        各字段独立取值。
 */
/**
 * 找到 `.env.local` 所在目录并读出内容（找不到就返回空对象）。
 *
 * 候选顺序与 `PiRuntime.projectRootForEnv` 保持一致 —— 两处不一致会导致
 * "runtime 说配好了、向导说没配"这类自相矛盾。这里把顺序集中一处，
 * runtime 那边继续用自己的私有实现（它还要返回目录本身），但顺序写在
 * 下面这份文档里，改一处必须同步另一处。
 *
 * 顺序：appPath（开发时的项目根）→ resourcesPath（打包后的可替换位置）→ cwd。
 */
export function envLocalCandidates(appPath?: string, resourcesPath?: string): string[] {
  const out: string[] = [];
  if (appPath) out.push(appPath);
  if (resourcesPath) out.push(resourcesPath);
  out.push(process.cwd());
  return out;
}

export function readEnvLocalFrom(candidates: string[]): Record<string, string> {
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, ".env.local"))) return readEnvLocal(dir);
    } catch {
      /* 不可读就试下一个 */
    }
  }
  return {};
}

export function resolveGateway(
  root: string,
  override?: Partial<GatewayConfig> | null,
): GatewayConfig | null {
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
   * 设置页的覆盖不从这里进 process.env：它由 pick() 直接取用，
   * 避免把用户 key 写进进程环境后，下一个没带覆盖的调用又捡到它。
   */
  for (const [k, v] of Object.entries(fileEnv)) {
    if (!process.env[k]) process.env[k] = v;
  }

  const pick = (envKey: string, fileKey: string, overrideValue?: string): string =>
    (overrideValue || process.env[envKey] || fileEnv[fileKey] || "").trim();

  const baseUrl = pick("CEREBRO_LLM_BASE_URL", "CEREBRO_LLM_BASE_URL", override?.baseUrl);
  const apiKey = pick("CEREBRO_LLM_API_KEY", "CEREBRO_LLM_API_KEY", override?.apiKey);

  if (!baseUrl || !apiKey) return null;

  /**
   * api 必须跟着回传。以前这里漏了它，设置页选「Anthropic 兼容」也能保存成功，
   * 但 downstream 拿到的 gw.api 恒为 undefined，注册 provider 时一律按 OpenAI 兼容处理，
   * 请求发到 /chat/completions 而不是 /v1/messages —— 用户看到的就是「换了协议没生效」。
   */
  const apiRaw = (override?.api || process.env.CEREBRO_LLM_API || fileEnv.CEREBRO_LLM_API || "").trim();

  /**
   * 模型与 provider 标识**不做默认值兜底**。
   *
   * ## 为什么删掉 `|| "deepseek-flash"` / `|| "baizhi"`（2026-11-10）
   *
   * 这两个默认值让「用户没配模型」也能悄悄发请求，而且用的是用户
   * 从没选过的模型 —— 界面上写着 A，实际上在用 B，属于最难排查的
   * 静默替换。用户配了什么就必须用什么；没配就明确返回 null，
   * 由调用方走「未配置」分支把状态说清楚，而不是替用户猜一个。
   *
   * 只配了地址和 key 却没写模型时，返回 null 与「完全没配」同一语义，
   * 调用方已有的「未配置模型」提示会照常出现 —— 这正是我们要的：
   * 让缺配置暴露出来，而不是被默认值掩盖。
   */
  const model = pick("CEREBRO_LLM_MODEL", "CEREBRO_LLM_MODEL", override?.model);
  const providerId = pick("CEREBRO_LLM_PROVIDER_ID", "CEREBRO_LLM_PROVIDER_ID", override?.providerId);
  if (!model || !providerId) return null;

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    providerId,
    api: apiRaw === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
  };
}

/**
 * 网关指纹：任何一项（含 API Key、协议）变了都必须重建运行时。
 *
 * 为什么不用 `providerId|model|baseUrl`：只换 Key 时这三项不变，旧 runtime
 * 里固化着旧 key，界面显示「已生效」而请求仍旧被 402 拒。指纹必须覆盖 key。
 *
 * 返回的是散列，不含明文 key —— 这个值将来可能被写进日志/诊断文件。
 */
export function gatewaySignature(cfg: GatewayConfig | null | undefined): string {
  if (!cfg) return "";
  const raw = [
    cfg.providerId.trim(),
    cfg.model.trim(),
    cfg.baseUrl.trim().replace(/\/+$/, ""),
    cfg.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
    cfg.apiKey.trim(),
  ].join("\n");
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
