/**
 * 模型凭据状态诊断 —— 回答"我现在能不能发消息，不能的话缺哪一项"。
 *
 * ## 为什么需要独立的诊断模块
 *
 * 现状（实测 2026-11-12）：`~/.pi/agent/auth.json` 是 `{}`，`.env.local` 没有，
 * 设置里也没有网关。此时 app 能正常启动、会话能建、工具能挂、界面一切正常，
 * 直到用户按下发送 —— 然后要么报一句 `没有可用的模型凭据：请先运行 pi auth`，
 * 要么更糟：**发出去了没反应**。
 *
 * 这是最坏的失败形态。它的问题不在"缺配置"，而在**缺配置这件事没有
 * 在界面上变成一个可操作的入口** —— 用户被指向 `pi auth`，那是 Pi CLI 的
 * 命令，而用户装的是桌面应用，根本没有那个入口。
 *
 * ## 四种"没有凭据"必须分开说
 *
 *   1. `no-gateway`      —— 完全没配（新装用户的默认状态）
 *   2. `partial-gateway` —— 配了一半（填了地址没填 key，或没填模型）
 *   3. `unreachable`     —— 配了但连不上（地址错 / 网络 / 证书）
 *   4. `rejected`        —— 连上了但被拒（401 key 错 / 402 额度 / 429 限流）
 *
 * 四种的修复动作完全不同：1 要引导填写；2 要指出**缺哪一项**；
 * 3 要建议检查地址；4 要区分"换 key"还是"充值"。混成一句话
 * "未配置"，用户只能猜。
 *
 * ## 这个模块是纯函数
 *
 * 不做 IO、不碰 network、不读 Electron。所有输入由调用方注入（真实网关
 * 解析结果、真实探测结果）。这样门禁能脱离 Electron 直接断言判定表。
 */

/** 凭据诊断结果。`ok: true` 之外的所有分支都必须能指导下一步动作。 */
export type CredentialStatus =
  | { kind: "ok"; providerId: string; model: string; baseUrl: string; source: CredentialSource }
  | { kind: "no-gateway"; message: string; action: "open-setup" }
  | {
      kind: "partial-gateway";
      message: string;
      /** 具体缺哪几项，按界面表单顺序。 */
      missing: Array<"baseUrl" | "apiKey" | "model" | "providerId">;
      action: "complete-form";
    }
  | { kind: "unreachable"; message: string; detail?: string; action: "check-url" }
  | { kind: "rejected"; message: string; httpStatus?: number; detail?: string; action: "replace-key" | "top-up" };

/** 凭据从哪来的 —— 决定"要改哪里"。 */
export type CredentialSource = "settings" | "env" | "env-local";

/** 网关配置的原始分项（各来源各自可能有值，未合并）。 */
export interface RawCredentialParts {
  /** 设置页保存的值。 */
  settings?: Partial<{ baseUrl: string; apiKey: string; model: string; providerId: string }> | null;
  /** 进程环境变量里的值。 */
  env?: Partial<{ baseUrl: string; apiKey: string; model: string; providerId: string }> | null;
  /** .env.local 文件里的值。 */
  fileEnv?: Partial<{ baseUrl: string; apiKey: string; model: string; providerId: string }> | null;
}

const FIELDS = ["baseUrl", "apiKey", "model", "providerId"] as const;
type Field = (typeof FIELDS)[number];

const trimOrEmpty = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * 逐字段按优先级取第一个非空值，同时记录来源。
 *
 * **按字段而不是按整块**取，是为了正确处理"地址来自 .env.local、
 * key 来自设置页"这种混合状态 —— 这在用户先改 env 再上界面改 key 时很常见。
 */
export function resolveParts(parts: RawCredentialParts): {
  values: Record<Field, string>;
  sources: Record<Field, CredentialSource | null>;
  /** 混合来源（多个字段来自不同位置）时为 true，用于提示"注意你在改哪一处"。 */
  mixed: boolean;
} {
  const layers: Array<[CredentialSource, Partial<Record<Field, string>> | null | undefined]> = [
    ["settings", parts.settings],
    ["env", parts.env],
    ["env-local", parts.fileEnv],
  ];
  const values = {} as Record<Field, string>;
  const sources = {} as Record<Field, CredentialSource | null>;
  for (const f of FIELDS) {
    values[f] = "";
    sources[f] = null;
    for (const [src, layer] of layers) {
      const v = trimOrEmpty(layer?.[f]);
      if (v) {
        values[f] = v;
        sources[f] = src;
        break;
      }
    }
  }
  const used = new Set(Object.values(sources).filter((s): s is CredentialSource => s !== null));
  return { values, sources, mixed: used.size > 1 };
}

/**
 * 未探测前能下的结论。
 *
 * 注意：这里**不下"能用"的结论**。凭据齐全只说明"配了"，
 * 不说明"能连上、key 有效"。要 `ok` 必须经过 probe（见 `judgeProbe`）。
 */
export function judgeConfigured(parts: RawCredentialParts): {
  status: CredentialStatus;
  resolved: ReturnType<typeof resolveParts>;
} {
  const resolved = resolveParts(parts);
  const missing = FIELDS.filter((f) => !resolved.values[f]);

  if (missing.length === FIELDS.length) {
    return {
      resolved,
      status: {
        kind: "no-gateway",
        message: "还没有配置模型。填好下面的四项就能开始对话。",
        action: "open-setup",
      },
    };
  }
  if (missing.length > 0) {
    /* 说清缺哪几项，而不是笼统"未配置" */
    const label: Record<Field, string> = {
      baseUrl: "接口地址",
      apiKey: "API Key",
      model: "模型 ID",
      providerId: "Provider 标识",
    };
    return {
      resolved,
      status: {
        kind: "partial-gateway",
        message: `配置还缺：${missing.map((m) => label[m]).join("、")}`,
        missing: missing as Array<"baseUrl" | "apiKey" | "model" | "providerId">,
        action: "complete-form",
      },
    };
  }
  /* 齐全 —— 但"齐全"不等于"可用"，交给 probe 判 */
  return {
    resolved,
    status: {
      kind: "ok",
      providerId: resolved.values.providerId,
      model: resolved.values.model,
      baseUrl: resolved.values.baseUrl,
      source: resolved.sources.apiKey ?? "settings",
    },
  };
}

/** 探测结果（调用方真发一次最小请求后传进来）。 */
export interface ProbeOutcome {
  ok: boolean;
  /** HTTP 状态码（网络层失败时为 undefined）。 */
  httpStatus?: number;
  /** 错误正文（网关返回的 message，或异常信息）。 */
  detail?: string;
}

/**
 * 把探测结果翻译成可操作的诊断。
 *
 * ## 为什么要按状态码分类，而不是只显示 error 字符串
 *
 * 实测过的三种：401（key 不认）、402（成员余额不足）、400001（协议不对）。
 * 直接抛给用户 `400001` 没有任何意义。分类之后：
 *   · 401/403 → "key 无效或已过期，去换一个"
 *   · 402     → "额度用完了，去充值或换 key"
 *   · 429     → "被限流了，等一下再试"
 *   · 0/无码  → "连不上，检查地址"
 *
 * 无法归类的状态码**不猜**，原样带出来并给一句中性建议 —— 编一个
 * "可能是额度问题"会把人带到错误方向。
 */
export function judgeProbe(outcome: ProbeOutcome): CredentialStatus {
  if (outcome.ok) {
    return {
      kind: "ok",
      providerId: "",
      model: "",
      baseUrl: "",
      source: "settings",
    };
  }

  const code = outcome.httpStatus;
  const detail = outcome.detail?.trim() || undefined;

  if (code === 401 || code === 403) {
    return {
      kind: "rejected",
      message: "API Key 无效或已过期",
      httpStatus: code,
      detail,
      action: "replace-key",
    };
  }
  if (code === 402) {
    return {
      kind: "rejected",
      message: "账户额度不足",
      httpStatus: code,
      detail,
      action: "top-up",
    };
  }
  if (code === 429) {
    return {
      kind: "rejected",
      message: "被限流，稍后重试",
      httpStatus: code,
      detail,
      action: "replace-key",
    };
  }
  if (code === 400 || code === 422) {
    return {
      kind: "unreachable",
      message: "网关拒绝了请求，检查接口地址与协议（OpenAI 兼容 / Anthropic 兼容）",
      detail,
      action: "check-url",
    };
  }
  if (code === undefined) {
    return {
      kind: "unreachable",
      message: "连不上网关，检查接口地址与网络",
      detail,
      action: "check-url",
    };
  }
  return {
    kind: "rejected",
    message: `网关返回 ${code}`,
    httpStatus: code,
    detail,
    action: "replace-key",
  };
}

/**
 * 该不该弹首次运行向导。
 *
 * ## 判定规则刻意保守
 *
 * 只有**确定没有可用配置**时才弹。拿不准时一律不弹 —— 拦着一个
 * 已经配好的用户去填表，比让他晚一秒看到错误消息糟糕得多。
 *
 * 具体：
 *   · `no-gateway`     → 弹（新装 / 全空）
 *   · `partial-gateway`→ 弹（配了一半，多半是上次没填完）
 *   · `unreachable` / `rejected` → **不弹**（配置在，是网络/key 问题，
 *     弹表单会让人以为要重新填，实际只需要换 key 或等一会儿）
 *   · `ok`             → 不弹
 */
export function shouldShowSetup(status: CredentialStatus): boolean {
  return status.kind === "no-gateway" || status.kind === "partial-gateway";
}

/** 退出向导的最小条件：四项齐全。探测成功不是必须（用户可能在公司内网、稍后才通）。 */
export function canLeaveSetup(status: CredentialStatus): boolean {
  return status.kind === "ok";
}

/**
 * 是不是"本地端点"（本机回环地址）。
 *
 * ## 为什么单独认它
 *
 * 实测（2026-11-12，本机 Ollama 0.1x）：
 *
 *     POST http://127.0.0.1:11434/v1/chat/completions
 *     -H "Authorization: Bearer ollama"   → 200
 *     （不带 Authorization）               → 200
 *
 * 本机推理服务（Ollama / LM Studio / vLLM / llama.cpp server）**不校验 key**。
 * 所以"没填 key"在这些端点上不是错误配置，而是一种正当用法。
 *
 * ## 当前的真实限制（如实记录，不粉饰）
 *
 * 架构上**还不支持空 key**：`syncGatewayEnv` 会把空字符串写进
 * `process.env.CEREBRO_LLM_API_KEY`，而 `resolveGateway` 的 `pick()`
 * 用 `||` 兜底，空串就是"没有" → 整体返回 null → 判为未配置。
 *
 * 也就是说本地用户现在**必须随便填一个占位 key**（如 `ollama`）才能用。
 * 这条判定存在的意义是：向导文案可以据此提示"本地模型随便填个占位值"，
 * 而不是让人卡在"我没有 API Key"上面放弃。
 *
 * 真要支持空 key，需要改 `syncGatewayEnv` 的写入策略 + `pick()` 的
 * 空串语义 —— 那会牵动"清空网关"的现有行为，风险大于收益，
 * 不在本次范围内。
 */
export function isLocalEndpoint(baseUrl: string | null | undefined): boolean {
  const raw = (baseUrl ?? "").trim();
  if (!raw) return false;
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  /* 127.0.0.0/8 */
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  /* 容器内常见：host.docker.internal */
  if (host === "host.docker.internal") return true;
  return false;
}
