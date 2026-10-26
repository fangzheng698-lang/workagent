/**
 * 工具安装面板 —— npx 包 / 本地脚本 / 技能，三个来源统一入口。
 *
 * ## 交互设计原则
 *
 * 1. **先审后装，且审查结果必须给人看**
 *    用户要能看懂"它想干什么"（联网到哪、要不要执行命令、有没有凭证），
 *    而不是只看到一个红色的"不安全"。
 * 2. **"能用"由探活证明**
 *    装完立刻显示真实握手拿到的工具清单 —— 这才叫装好了。
 *    模型说"已安装"不算数，配置文件有内容也不算数。
 * 3. **blocked 不给"强行继续"**
 *    只给"取消"。full 信任下的跳过在运行时层做，不在 UI 上开按钮 ——
 *    否则用户会养成无脑点过去的习惯。
 * 4. **凭据后填，且不回显**
 *    安装前先声明需要哪些 env，装完提示"还缺 X"，用户再去填；
 *    界面只显示"已设置（32 位，末四位 abcd）"。
 */
import { useEffect, useState } from "react";
import {
  AlertTriangle, Check, Download, KeyRound, Loader2,
  ShieldAlert, ShieldCheck, Terminal, X,
} from "lucide-react";
import type { AuditResult, DryRunResult, McpProbeResult, SecretInfo } from "../bridge";
import type { Runtime } from "../usePiRuntime";

type Source = "npx" | "script" | "skill-git";

const SOURCE_LABEL: Record<Source, string> = {
  npx: "npm 包（npx）",
  script: "本地脚本",
  "skill-git": "技能仓库（git）",
};

/** 严重度对应的视觉语气。 */
const SEVERITY_STYLE: Record<string, { icon: string; tone: string; label: string }> = {
  block: { icon: "block", tone: "danger", label: "必须中止" },
  warn: { icon: "warn", tone: "warn", label: "需确认" },
  info: { icon: "info", tone: "", label: "提示" },
};

export default function InstallPanel({
  rt, notify, onClose,
}: { rt: Runtime; notify: (m: string) => void; onClose: () => void }) {
  const [source, setSource] = useState<Source>("npx");
  const [name, setName] = useState("");
  const [pkgOrPath, setPkgOrPath] = useState("");
  const [description, setDescription] = useState("");
  const [envKeys, setEnvKeys] = useState("");
  const [busy, setBusy] = useState<"" | "audit" | "dryrun" | "probe" | "install">("");
  const [audit, setAudit] = useState<(AuditResult & { secureCredStore?: boolean }) | null>(null);
  const [dry, setDry] = useState<DryRunResult | null>(null);
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [err, setErr] = useState("");
  const [installed, setInstalled] = useState<{ name: string; tools: string[] } | null>(null);

  /* 凭据 */
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [secureStore, setSecureStore] = useState<boolean | null>(null);
  const [editKey, setEditKey] = useState("");
  const [editVal, setEditVal] = useState("");

  /* 技能仓库扫描结果 */
  const [scan, setScan] = useState<{
    ok: boolean;
    error?: string;
    skills: Array<{
      relPath: string; name: string; description: string;
      audit: AuditResult; needsShell: boolean; urls: string[];
    }>;
  } | null>(null);
  const [picked, setPicked] = useState("");

  const requiredEnv = envKeys.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

  useEffect(() => {
    void (async () => {
      try {
        setSecureStore(await rt.credentialStoreSecure());
        setSecrets(await rt.toolSecrets());
      } catch { /* 未连接 */ }
    })();
  }, [rt]);

  /** 第一步：审查（不执行任何东西）。技能仓库走"扫描"分支。 */
  const runAudit = async () => {
    setErr(""); setAudit(null); setProbe(null); setInstalled(null); setScan(null);
    if (!pkgOrPath.trim()) {
      setErr(source === "npx" ? "填 npm 包名" : source === "script" ? "填脚本路径" : "填 git 仓库地址");
      return;
    }
    if (source === "skill-git") {
      setBusy("audit");
      try {
        const r = await rt.scanSkillRepo(pkgOrPath.trim());
        setScan(r);
        if (!r.ok) setErr(r.error ?? "扫描失败");
        else if (r.skills.length === 0) setErr("仓库里没有可安装的技能");
        else if (r.skills.length === 1) {
          // 只有一个就直接选中，省一次点击
          setPicked(r.skills[0].relPath);
          setName(r.skills[0].name);
        }
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy("");
      }
      return;
    }
    if (!name.trim()) { setErr("先填工具名（会成为 mcp__<名字>__<工具> 的前缀）"); return; }
    setBusy("audit");
    try {
      const r = source === "npx"
        ? await rt.auditInstall({ kind: "npm-package", name: name.trim(), packageSpec: pkgOrPath.trim() })
        : await rt.auditInstall({ kind: "local-script", name: name.trim(), scriptPath: pkgOrPath.trim() });
      setAudit(r);
      if (r.verdict === "blocked") setErr("审查未通过：存在必须中止的问题");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  /** 第三步：权限预演（真的跑一遍，看它碰了什么）。 */
  const runDryRun = async () => {
    setErr(""); setBusy("dryrun");
    try {
      const r = await rt.dryRunMcp({
        source: source === "npx" ? "npx" : "script",
        packageSpec: source === "npx" ? pkgOrPath.trim() : undefined,
        scriptPath: source === "npx" ? undefined : pkgOrPath.trim(),
        owner: name.trim(),
        requiredEnv,
        timeoutMs: 25000,
      });
      setDry(r);
      if (r.divergence.sensitivePaths.length > 0) {
        setErr(`预演发现越界访问：${r.divergence.sensitivePaths.join("；")}`);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  /** 第二步：只探活（真的 spawn 一次）。技能没有"探活"概念，直接放行。 */
  const runProbe = async () => {
    setErr("");
    if (source === "skill-git") { setProbe({ ok: true, tools: [] }); return; }
    setBusy("probe");
    try {
      const p = await rt.probeMcp({
        source: source === "npx" ? "npx" : "script",
        packageSpec: source === "npx" ? pkgOrPath.trim() : undefined,
        scriptPath: source === "npx" ? undefined : pkgOrPath.trim(),
        owner: name.trim(),
        requiredEnv,
      });
      setProbe(p);
      if (!p.ok) setErr(`探活失败（${p.stage}）：${p.error}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  /** 第三步：安装。技能走 installSkill，MCP 走 installMcp。 */
  const doInstall = async () => {
    setErr(""); setBusy("install");
    try {
      if (source === "skill-git") {
        if (!picked) { setErr("先在上面选一个技能"); setBusy(""); return; }
        const r = await rt.installSkill({
          source: "git",
          name: name.trim() || picked.split("/").pop() || "skill",
          repoUrl: pkgOrPath.trim(),
          relPath: picked,
          confirmed: true,
        });
        if (r.ok) {
          notify(`技能已安装「${r.meta?.name ?? name}」${r.needsRestart ? "（需重启生效）" : ""}`);
          setInstalled({ name: r.meta?.name ?? name, tools: [] });
        } else {
          setErr(`${r.stage ? `[${r.stage}] ` : ""}${r.error}`);
          if (r.audit) setAudit(r.audit);
        }
        return;
      }

      const r = await rt.installMcp({
        name: name.trim(),
        source: source === "npx" ? "npx" : "script",
        packageSpec: source === "npx" ? pkgOrPath.trim() : undefined,
        scriptPath: source === "npx" ? undefined : pkgOrPath.trim(),
        description: description.trim() || undefined,
        requiredEnv,
        confirmed: true,
      });
      if (r.ok) {
        setInstalled({ name: name.trim(), tools: r.tools ?? [] });
        notify(`已安装「${name}」：${r.tools?.length ?? 0} 个工具`);
        setSecrets(await rt.toolSecrets());
      } else {
        setErr(`${r.stage ? `[${r.stage}] ` : ""}${r.error}`);
        if (r.audit) setAudit(r.audit);
        if (r.probe) setProbe(r.probe);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const saveSecret = async () => {
    if (!editKey.trim()) { notify("填环境变量名（如 GITLAB_TOKEN）"); return; }
    const r = await rt.setToolSecret({ owner: name.trim(), key: editKey.trim(), value: editVal });
    if (r.ok) {
      notify(editVal ? `已保存 ${editKey}` : `已清除 ${editKey}`);
      setSecrets(await rt.toolSecrets());
      setEditVal("");
    } else notify(`失败：${r.error}`);
  };

  const isSkill = source === "skill-git";
  const dryRunBlocked = Boolean(dry && dry.divergence.sensitivePaths.length > 0);
  const dryRunNeedsConfirm = Boolean(
    dry && !dryRunBlocked
    && (dry.divergence.internalHosts.length > 0 || dry.divergence.spawned.length > 0),
  );
  const stageable = isSkill
    ? Boolean(scan?.ok && picked)
    : Boolean(audit && audit.verdict !== "blocked");
  /**
   * 技能装完不需要探活；MCP 必须**预演不越界 + 探活通过**才允许写入。
   * 两个条件任一缺失都挡住 —— 这是"不能带病上线"的落点。
   */
  const canInstall = isSkill
    ? stageable
    : (stageable && Boolean(probe?.ok) && Boolean(dry) && !dryRunBlocked);

  return (
    <div className="install-panel">
      <header className="install-head">
        <div>
          <b><Download size={15} /> 安装工具</b>
          <small>审查通过 → 真实探活 → 才写入配置。跳过任何一步都不会产出一个能用的工具。</small>
        </div>
        <button className="icon-button" onClick={onClose}><X size={15} /></button>
      </header>

      {secureStore === false && (
        <div className="notice warn">
          <ShieldAlert size={16} />
          <span>
            系统钥匙串不可用，凭据将用本机密钥加密保存（<code>secure=false</code>）。
            配置文件被拷走仍能解开 —— 介意的话请改用环境变量注入。
          </span>
        </div>
      )}

      {/* ── 来源选择 ── */}
      <div className="install-sources">
        {(Object.keys(SOURCE_LABEL) as Source[]).map((s) => (
          <button
            key={s}
            className={`install-source ${source === s ? "active" : ""}`}
            onClick={() => { setSource(s); setAudit(null); setProbe(null); setErr(""); }}
          >
            {s === "npx" ? <Download size={13} /> : s === "script" ? <Terminal size={13} /> : <ShieldCheck size={13} />}
            {SOURCE_LABEL[s]}
          </button>
        ))}
      </div>

      {/* ── 基本字段 ── */}
      <div className="install-form">
        {!isSkill && (
          <label>
            工具名
            <input value={name} placeholder="gitlab-mr（会成为工具前缀）"
              onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        <label>
          {source === "npx" ? "npm 包名" : source === "script" ? "脚本路径" : "git 仓库地址"}
          <input
            value={pkgOrPath}
            placeholder={source === "npx" ? "@modelcontextprotocol/server-everything"
              : source === "script" ? "/path/to/server.mjs" : "https://github.com/user/skills"}
            onChange={(e) => setPkgOrPath(e.target.value)} />
        </label>
        {!isSkill && (
          <>
            <label>
              用途说明（可选，会写进配置供人看）
              <input value={description} placeholder="查 GitLab MR 状态"
                onChange={(e) => setDescription(e.target.value)} />
            </label>
            <label>
              需要的环境变量（逗号分隔，值在下面凭据区填）
              <input value={envKeys} placeholder="GITLAB_TOKEN"
                onChange={(e) => setEnvKeys(e.target.value)} />
            </label>
          </>
        )}
        {isSkill && (
          <label>
            安装为（可改；默认取 SKILL.md 里的 name）
            <input value={name} placeholder="扫描后自动填入"
              onChange={(e) => setName(e.target.value)} />
          </label>
        )}
      </div>

      <div className="install-actions">
        <button className="btn subtle" disabled={!!busy} onClick={() => void runAudit()}>
          {busy === "audit"
            ? <><Loader2 size={13} className="spin" /> {isSkill ? "扫描中…" : "审查中…"}</>
            : isSkill ? "① 扫描仓库" : "① 静态审查"}
        </button>
        {!isSkill && (
          <button className="btn subtle" disabled={!!busy || !stageable} onClick={() => void runDryRun()}>
            {busy === "dryrun" ? <><Loader2 size={13} className="spin" /> 预演中…</> : "② 权限预演"}
          </button>
        )}
        {!isSkill && (
          <button className="btn subtle" disabled={!!busy || !stageable || !dry || dryRunBlocked} onClick={() => void runProbe()}>
            {busy === "probe" ? <><Loader2 size={13} className="spin" /> 握手中…</> : "③ 探活测试"}
          </button>
        )}
        <button className="btn primary" disabled={!!busy || !canInstall} onClick={() => void doInstall()}>
          {busy === "install"
            ? <><Loader2 size={13} className="spin" /> 安装中…</>
            : isSkill ? "② 安装所选技能" : "④ 写入并启用"}
        </button>
      </div>

      {/* ── 技能仓库扫描结果：先看清有什么、各自要什么能力，再决定装哪个 ── */}
      {scan && (
        <section className="install-block" data-scan-ok={String(scan.ok)}>
          <header className="install-verdict">
            <ShieldCheck size={15} />
            <b>仓库扫描</b>
            <span className="muted-text">{scan.skills?.length ?? 0} 个技能</span>
          </header>
          {scan.error && <p className="muted-text">{scan.error}</p>}
          <div className="scan-list">
            {(scan.skills ?? []).map((s) => {
              const blocked = s.audit.verdict === "blocked";
              return (
                <button
                  key={s.relPath}
                  className={`scan-item ${picked === s.relPath ? "picked" : ""} ${blocked ? "blocked" : ""}`}
                  disabled={blocked}
                  onClick={() => { setPicked(s.relPath); setName(s.name); }}
                >
                  <div className="scan-item-main">
                    <b>{s.name}</b>
                    <code>{s.relPath}</code>
                    <p>{s.description || "（无描述）"}</p>
                  </div>
                  <div className="scan-item-tags">
                    {blocked
                      ? <span className="tag danger">不可安装</span>
                      : s.audit.verdict === "needs-confirm"
                        ? <span className="tag warn">需确认</span>
                        : <span className="tag ok">通过</span>}
                    {s.needsShell && <span className="tag warn">含命令步骤</span>}
                    {s.urls.length > 0 && <span className="tag">外链 {s.urls.length}</span>}
                  </div>
                </button>
              );
            })}
          </div>
          {scan.skills?.some((s) => s.audit.verdict === "blocked") && (
            <p className="muted-text">
              标记「不可安装」的技能含必须中止的问题（如要求隐瞒行为或外发数据），不提供安装入口。
            </p>
          )}
        </section>
      )}

      {err && (
        <div className="notice danger">
          <AlertTriangle size={16} />
          <span>{err}</span>
        </div>
      )}

      {/* ── 审查结果 ── */}
      {audit && (
        <section className="install-block" data-audit-verdict={audit.verdict}>
          <header className={`install-verdict ${audit.verdict}`}>
            {audit.verdict === "pass" ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
            <b>
              {audit.verdict === "pass" ? "审查通过" :
                audit.verdict === "needs-confirm" ? "需要你确认" : "审查未通过"}
            </b>
            <span className="muted-text">
              {audit.findings.length} 条结论
            </span>
          </header>

          {/* 能力摘要：一句话说清"它想干什么" */}
          <div className="install-caps">
            {audit.capabilities.shell && <span className="tag warn">可执行命令</span>}
            {audit.capabilities.filesystem && <span className="tag warn">写文件</span>}
            {audit.capabilities.credentials && <span className="tag danger">涉及凭据</span>}
            {audit.capabilities.network.length > 0 && (
              <span className="tag">
                联网：{audit.capabilities.network.slice(0, 4).join(", ")}
                {audit.capabilities.network.length > 4 ? ` 等 ${audit.capabilities.network.length} 个` : ""}
              </span>
            )}
            {!audit.capabilities.shell && !audit.capabilities.filesystem
              && !audit.capabilities.credentials && audit.capabilities.network.length === 0 && (
              <span className="tag">未发现明显能力诉求</span>
            )}
          </div>

          <ul className="install-findings">
            {audit.findings.map((f, i) => {
              const st = SEVERITY_STYLE[f.severity] ?? SEVERITY_STYLE.info;
              return (
                <li key={`${f.rule}-${i}`} className={`finding ${st.tone}`}>
                  <span className="finding-sev">{st.label}</span>
                  <div>
                    <p>{f.message}</p>
                    {f.snippet && <code>{f.snippet}</code>}
                    {f.line != null && <small className="muted-text">第 {f.line} 行 · 规则 {f.rule}</small>}
                  </div>
                </li>
              );
            })}
            {audit.findings.length === 0 && (
              <li className="finding"><Check size={13} /> 没有命中任何危险模式</li>
            )}
          </ul>

          {audit.verdict === "blocked" && (
            <p className="muted-text">
              含必须中止的问题，不提供"强行继续"。若是你自己的可信代码，
              可用 full 信任发起（运行时层放行，UI 不设按钮）。
            </p>
          )}
        </section>
      )}

      {/* ── 预演结果：真的跑过了，这是实际行为而非文本推测 ── */}
      {dry && (
        <section className="install-block" data-dryrun-blocked={String(dryRunBlocked)}>
          <header className={`install-verdict ${dryRunBlocked ? "blocked" : dryRunNeedsConfirm ? "needs-confirm" : "pass"}`}>
            {dryRunBlocked ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
            <b>{dryRunBlocked ? "预演发现越界行为" : "预演完成"}</b>
            <span className="muted-text">{dry.accesses.length} 次访问 · {(dry.elapsedMs / 1000).toFixed(1)}s</span>
          </header>

          {dry.error && <p className="muted-text">预演异常：{dry.error}</p>}

          {dry.divergence.sensitivePaths.length > 0 && (
            <ul className="findings-mini">
              {dry.divergence.sensitivePaths.map((s, i) => (
                <li key={i} className="danger"><ShieldAlert size={12} />{s}</li>
              ))}
            </ul>
          )}
          {dry.divergence.internalHosts.length > 0 && (
            <ul className="findings-mini">
              {dry.divergence.internalHosts.map((s, i) => (
                <li key={i} className="warn"><AlertTriangle size={12} />{s}</li>
              ))}
            </ul>
          )}
          {dry.divergence.spawned.length > 0 && (
            <ul className="findings-mini">
              {dry.divergence.spawned.map((s, i) => (
                <li key={i} className="warn"><Terminal size={12} />派生进程 {s}</li>
              ))}
            </ul>
          )}

          {/* 实际访问清单：折叠展示，默认只看前几条 */}
          {dry.accesses.length > 0 && (
            <details className="dryrun-access">
              <summary>实际访问清单（{dry.accesses.length}）</summary>
              <div className="dryrun-list">
                {dry.accesses.slice(0, 60).map((a, i) => (
                  <div key={i} className={`dryrun-row ${a.kind}`}>
                    <span className="dryrun-kind">{a.kind}</span>
                    <code>{a.target}</code>
                    {a.count > 1 && <span className="muted-text">×{a.count}</span>}
                  </div>
                ))}
              </div>
            </details>
          )}

          {dryRunBlocked && (
            <p className="muted-text">
              访问了本不该碰的敏感路径，已阻止安装。这不是源码文本推测，
              是预演过程中真实记录到的行为。
            </p>
          )}
        </section>
      )}

      {/* ── 探活结果：这才是"能用"的证据 ── */}
      {probe && (
        <section className="install-block" data-probe-ok={String(probe.ok)}>
          <header className={`install-verdict ${probe.ok ? "pass" : "blocked"}`}>
            {probe.ok ? <ShieldCheck size={15} /> : <AlertTriangle size={15} />}
            <b>{probe.ok ? `握手成功：${probe.tools.length} 个工具` : "握手失败"}</b>
            {probe.serverInfo?.name && <span className="muted-text">{probe.serverInfo.name}</span>}
            {typeof probe.elapsedMs === "number" && (
              <span className="muted-text">{(probe.elapsedMs / 1000).toFixed(1)}s</span>
            )}
          </header>

          {probe.ok ? (
            <div className="probe-tools">
              {probe.tools.map((t) => (
                <div className="probe-tool" key={t.name}>
                  <code>{t.name}</code>
                  <span className="muted-text">{t.description?.slice(0, 70)}</span>
                  {t.annotations?.destructiveHint && <span className="tag danger">破坏性</span>}
                  {t.annotations?.readOnlyHint && <span className="tag">只读</span>}
                  {t.annotations?.openWorldHint && <span className="tag">出网</span>}
                </div>
              ))}
            </div>
          ) : (
            <div>
              <p className="muted-text">失败阶段：{probe.stage}</p>
              {probe.stderrTail && <pre className="probe-stderr">{probe.stderrTail}</pre>}
            </div>
          )}
        </section>
      )}

      {/* ── 安装成功 ── */}
      {installed && (
        <div className="notice ok">
          <Check size={16} />
          <span>
            已安装「{installed.name}」，可用工具：
            {installed.tools.length ? installed.tools.join(", ") : "（探活未返回工具）"}。
            默认按需加载（不占上下文），可在工具页设为常驻。
          </span>
        </div>
      )}

      {/* ── 凭据区：只在声明了 env 时显示 ── */}
      {requiredEnv.length > 0 && (
        <section className="install-block">
          <header className="install-verdict"><KeyRound size={15} /><b>凭据</b>
            <span className="muted-text">只注入给这个工具，不进源码</span>
          </header>
          <div className="secret-list">
            {requiredEnv.map((k) => {
              const s = secrets.find((x) => x.owner === name.trim() && x.key === k);
              return (
                <div className="secret-row" key={k}>
                  <code>{k}</code>
                  {s ? (
                    <span className="tag ok">已设置 · {s.length} 位 · 末四位 {s.tail}</span>
                  ) : (
                    <span className="tag danger">未设置</span>
                  )}
                </div>
              );
            })}
          </div>
          <div className="secret-form">
            <input value={editKey} placeholder={requiredEnv[0]} onChange={(e) => setEditKey(e.target.value)} />
            <input type="password" value={editVal} placeholder="值（留空=删除）"
              onChange={(e) => setEditVal(e.target.value)} />
            <button className="btn subtle" onClick={() => void saveSecret()}>保存</button>
          </div>
        </section>
      )}
    </div>
  );
}
