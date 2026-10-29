/**
 * 把用户填的 OpenAI 兼容端点写成 Pi 能加载的 provider。
 *
 * models.json 里的百智只是默认端点，不是唯一端点。
 * 用户换地址、模型和 Key 后，启动不能再要求这个模型预先写进仓库文件。
 */

export interface CustomModelInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId: string;
}

export interface CustomProviderFile {
  providers: Record<string, {
    name: string;
    baseUrl: string;
    api: "openai-completions";
    apiKey: string;
    compat: { supportsDeveloperRole: false };
    models: Array<{
      id: string;
      name: string;
      reasoning: false;
      input: ["text"];
      cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
      contextWindow: number;
      maxTokens: number;
    }>;
  }>;
}

export function customProviderFile(input: CustomModelInput): CustomProviderFile | null {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  const apiKey = input.apiKey.trim();
  const model = input.model.trim();
  const providerId = input.providerId.trim();
  if (!baseUrl || !apiKey || !model || !providerId) return null;
  let parsed: URL;
  try { parsed = new URL(baseUrl); }
  catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return {
    providers: {
      [providerId]: {
        name: providerId,
        baseUrl,
        api: "openai-completions",
        apiKey,
        compat: { supportsDeveloperRole: false },
        models: [{
          id: model,
          name: model,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        }],
      },
    },
  };
}
