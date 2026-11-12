/**
 * 首次运行向导 —— 没有可用模型凭据时的整页引导。
 *
 * ## 为什么是整页门，而不是一个 toast / 横幅
 *
 * 现状：`~/.pi/agent/auth.json` 为 `{}` 且没有任何网关配置时，应用能启动、
 * 会话能建、界面一切正常，按下发送才有反应。而报错给的是
 * 「请先运行 `pi auth`」—— 那是 Pi CLI 的命令，桌面应用用户根本没有入口。
 *
 * 一个横幅解决不了这个问题：用户会把它当提示划掉，然后在同一个死点上
 * 再撞一次。所以做成**门** —— 和 `LoginGate` 同一个理由：让"没配好"
 * 在结构上就进不了主界面，而不是靠提示语提醒。
 *
 * ## 与 LoginGate 的关系（顺序不能反）
 *
 * 账户门在前、凭据门在后。理由：会话目录按用户分区，没登录就不能
 * 建会话；而"配模型"这件事本身与账户无关（换了账户也该复用同一份网关配置，
 * 只是 key 存在 userData 下）。反过来的话，未登录用户会先被要求填 API Key，
 * 填完才发现还要建账户 —— 两次打断，第二次更没道理。
 *
 * ## "先测后存"
 *
 * 保存之前必须能点"测试连接"，且测试用的是**表单里的当前值**、
 * 不写盘、不动运行时（见 `cerebro:gateway:test` 的注释）。
 * 直接保存的后果是：key 填错了也保存成功，用户重启一次才发现问题，
 * 而那时已经离"我刚才填了什么"很远了。
 *
 * ## 允许"先跳过"
 *
 * 不强制。有人就是要用本地/离线模型，或者打算稍后再配。
 * 跳过后主界面会持续显示"未配置模型"，发送时给出明确提示 —— 这比
 * 把人锁在一个填不对就出不去的页面上要好。
 */

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Check, ExternalLink, KeyRound, Loader2, Link2, Plug } from "lucide-react";
import type { CredentialReport, ProviderApi } from "./bridge";

interface Props {
  /** 保存并重启 Runtime；返回是否成功。 */
  onSave: (cfg: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api: ProviderApi;
  }) => Promise<boolean>;
  /** 跳过向导（用户可能用本地模型 / 稍后再配）。 */
  onSkip: () => void;
}

type ProbeState =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "ok"; latencyMs?: number; message: string }
  | { state: "fail"; message: string; detail?: string; status?: number };

export function CredentialSetup({ onSave, onSkip }: Props) {
  const b = window.cerebro;
  const [loading, setLoading] = useState(true);
  const [report, setReport] = useState<CredentialReport | null>(null);

  const [api, setApi] = useState<ProviderApi>("openai-completions");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [providerId, setProviderId] = useState("");
  const [keyHint, setKeyHint] = useState("");
  const [isLocal, setIsLocal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probe, setProbe] = useState<ProbeState>({ state: "idle" });

  const load = useCallback(async () => {
    const r = await b?.credentialStatus?.().catch(() => null);
    setLoading(false);
    if (!r) return;
    setReport(r);
    /* 回填已存在的值，让"配了一半"的用户接着填，而不是从空白开始 */
    setApi(r.form.api ?? "openai-completions");
    setBaseUrl(r.form.baseUrl ?? "");
    setModel(r.form.model ?? "");
    setProviderId(r.form.providerId ?? "");
    setKeyHint(r.form.hasKey ? r.form.keyHint : "");
    setIsLocal(r.form.isLocal === true);
  }, [b]);

  useEffect(() => { void load(); }, [load]);

  const filled = [baseUrl, model, providerId].every((v) => v.trim().length > 0)
    && (apiKey.trim().length > 0 || keyHint.length > 0);

  const status = report?.status;
  const isPartial = status?.kind === "partial-gateway";
  const missing = status?.kind === "partial-gateway" ? status.missing : [];

  const runProbe = async () => {
    if (!filled) return;
    setProbe({ state: "testing" });
    const r = await b
      ?.testGateway({
        baseUrl: baseUrl.trim(),
        /* 用户没重填 key 时用已存的（主进程会按同样的来源链解析） */
        apiKey: apiKey.trim(),
        model: model.trim(),
        providerId: providerId.trim() || "custom",
        api,
      })
      .catch(() => null);
    if (!r) {
      setProbe({ state: "fail", message: "测试失败（没有拿到结果）" });
      return;
    }
    if (r.ok) {
      setProbe({ state: "ok", latencyMs: r.latencyMs, message: r.message || "连接正常" });
    } else {
      setProbe({
        state: "fail",
        message: r.message || "连接失败",
        detail: r.detail,
        status: r.status ?? undefined,
      });
    }
  };

  const submit = async () => {
    if (!filled) return;
    setSaving(true);
    const ok = await onSave({
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
      model: model.trim(),
      providerId: providerId.trim() || "custom",
      api,
    });
    setSaving(false);
    if (!ok) {
      setProbe({ state: "fail", message: "保存失败，检查设置文件是否可写", detail: report?.settingsPath });
    }
  };

  return (
    <div className="login-gate">
      <div className="login-card setup-card">
        <div className="login-brand">
          <div className="setup-badge"><Plug size={18} /></div>
          <div>
            <h1>连接模型</h1>
            <p className="muted-text">
              Cortex 不自带模型额度，需要你填一个兼容 OpenAI 或 Anthropic 的
              接口地址与 API Key。填好后存在本机，不上传。
            </p>
          </div>
        </div>

        {loading ? (
          <div className="setup-loading">
            <Loader2 size={14} className="spin" /> 正在检查凭据…
          </div>
        ) : (
          <>
            {/*
              状态行：把"缺什么"说清。
              只写"未配置"会让用户不知道是缺地址还是缺 key，
              于是四处乱填 —— 这款应用里最难排查的就是这种。
            */}
            {isPartial && (
              <div className="notice warn setup-notice">
                <AlertCircle size={13} />
                <span>
                  {status.message}
                  {" "}（已填的项已为你带出，只需补齐剩下的）
                </span>
              </div>
            )}

            <div className="field-row">
              <label>接口协议</label>
              <div className="mf-api">
                <button type="button" className={api === "openai-completions" ? "on" : ""}
                  onClick={() => { setApi("openai-completions"); setProbe({ state: "idle" }); }}>
                  OpenAI 兼容
                </button>
                <button type="button" className={api === "anthropic-messages" ? "on" : ""}
                  onClick={() => { setApi("anthropic-messages"); setProbe({ state: "idle" }); }}>
                  Anthropic 兼容
                </button>
              </div>
            </div>

            <SetupField
              label="接口地址"
              placeholder={api === "anthropic-messages"
                ? "https://api.anthropic.com"
                : "https://your-gateway.example.com/api/openai"}
              value={baseUrl}
              missing={missing.includes("baseUrl")}
              onChange={setBaseUrl}
              hint="OpenAI 兼容不含 /chat/completions，Anthropic 兼容不含 /v1/messages"
            />

            <SetupField
              label="API Key"
              placeholder={keyHint || (looksLocal(baseUrl) ? "ollama" : "sk-…")}
              value={apiKey}
              missing={missing.includes("apiKey")}
              onChange={setApiKey}
              type="password"
              hint={
                keyHint
                  ? `已保存一把 key（${keyHint}）。留空则继续用它。`
                  : looksLocal(baseUrl) || isLocal
                    /*
                     * 本地端点的提示必须说"填占位值"，不能说"可留空"。
                     *
                     * 实测：Ollama 不校验 key，`Bearer ollama` 和完全不带
                     * Authorization 都返回 200。但**当前架构不支持空 key** ——
                     * syncGatewayEnv 会把空串写进环境变量，resolveGateway 的
                     * pick() 用 `||` 兜底，空串等于"没有"，整体判为未配置。
                     * 所以必须给人一个能照做的具体动作：随便填。
                     */
                    ? "本地模型（Ollama / LM Studio）不校验 Key，随便填一个占位值即可，例如 ollama"
                    : "只存在本机 userData，不进构建产物"
              }
            />

            <div className="setup-grid">
              <SetupField
                label="模型 ID"
                placeholder="deepseek-v4-flash"
                value={model}
                missing={missing.includes("model")}
                onChange={setModel}
              />
              <SetupField
                label="Provider 标识"
                placeholder="baizhi"
                value={providerId}
                missing={missing.includes("providerId")}
                onChange={setProviderId}
                hint="本地注册名，自己起"
              />
            </div>

            {/* 探测结果 */}
            {probe.state === "ok" && (
              <div className="notice ok setup-notice">
                <Check size={13} />
                <span>
                  连接正常{probe.latencyMs != null ? `（${probe.latencyMs}ms）` : ""}
                  {probe.message && probe.message !== "连接正常" ? ` · ${probe.message}` : ""}
                </span>
              </div>
            )}
            {probe.state === "fail" && (
              <div className="notice danger setup-notice">
                <AlertCircle size={13} />
                <span>
                  {probe.message}
                  {probe.status ? `（HTTP ${probe.status}）` : ""}
                  {probe.detail ? <small className="setup-detail">{probe.detail}</small> : null}
                </span>
              </div>
            )}

            <div className="setup-actions">
              <button className="secondary-button" disabled={!filled || probe.state === "testing" || saving}
                onClick={() => void runProbe()}>
                {probe.state === "testing"
                  ? <><Loader2 size={14} className="spin" /> 测试中…</>
                  : <><Link2 size={14} /> 测试连接</>}
              </button>
              <button className="primary-button" disabled={!filled || saving}
                onClick={() => void submit()}>
                {saving ? <><Loader2 size={14} className="spin" /> 保存中…</> : <><KeyRound size={14} /> 保存并开始</>}
              </button>
            </div>

            <div className="setup-foot">
              <button className="link-button" onClick={onSkip}>
                稍后配置，先用本地能力
              </button>
              {report?.settingsPath && (
                <button className="link-button" title={report.settingsPath}
                  onClick={() => void b?.openPath?.(report.settingsPath).catch(() => null)}>
                  <ExternalLink size={11} /> 配置位置
                </button>
              )}
            </div>

            {/*
              混合来源提示：地址来自 .env.local、key 来自设置页这类状态下，
              用户改了设置页却没生效会非常困惑。直接说出来。
            */}
            {report?.form.mixed && (
              <p className="muted-text setup-mixed">
                注意：当前配置来自多个位置（
                {Object.entries(report.form.sources)
                  .filter(([, s]) => s && s !== "settings")
                  .map(([k, s]) => `${k === "baseUrl" ? "地址" : k === "apiKey" ? "Key" : k === "model" ? "模型" : "标识"}来自 ${s === "env" ? "环境变量" : ".env.local"}`)
                  .join("、")}
                ）。在这里保存会覆盖它们。
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function SetupField({
  label, value, placeholder, onChange, missing, type = "text", hint,
}: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
  missing?: boolean;
  type?: "text" | "password";
  hint?: string;
}) {
  return (
    <div className="login-field">
      <span className={missing ? "setup-missing" : ""}>
        {label}{missing ? "（缺）" : ""}
      </span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {hint ? <small className="setup-hint">{hint}</small> : null}
    </div>
  );
}

/**
 * 前端侧的本地端点判断（与主进程 `isLocalEndpoint` 同口径）。
 *
 * 为什么前端也要有一份：用户刚敲完地址、还没保存时，主进程返回的
 * `isLocal` 仍是旧值。要靠输入框里的当前值即时给出"key 随便填"的提示，
 * 否则他要先保存失败一次才知道。
 *
 * 只认回环地址与常见的容器宿主名，不做 DNS 解析 —— 解析失败或超时
 * 会让提示闪来闪去。
 */
function looksLocal(url: string): boolean {
  const raw = url.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "localhost"
      || host === "::1"
      || host === "[::1]"
      || host === "host.docker.internal"
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    /* 用户还在敲、URL 不完整 —— 不当成本地端点，避免误提示 */
    return false;
  }
}
