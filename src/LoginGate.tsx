/**
 * 登录门 —— 本机账户的第一道关（ADR-0016 P2），并串上凭据门。
 *
 * ## 两道门的顺序：账户 → 凭据
 *
 * 账户必须在前。会话目录按用户分区，没登录就没有"谁的会话"；
 * 而模型配置是应用级（存 userData），换了账户也该复用同一份网关。
 * 反过来的话，未登录用户会先被要求填 API Key，填完才发现还要建账户 ——
 * 两次打断，第二次更没道理。
 *
 * 凭据门的判定见 `credential-status.ts` 的 `shouldShowSetup`：
 * 只在**确定没有可用配置**时弹，拿不准一律不弹。
 *
 * ## 为什么是「门」而不是「页」
 *
 * Cortex 的会话、记忆、项目全按用户目录分区。若允许未登录状态下进主界面，
 * 第二个用户点「跳过」就直接读到第一个人的会话 —— 分区等于形同虚设。
 * 所以这里做成**门**：没有 activeUserId 就只渲染登录/建号，App 根本不挂载，
 * 主进程的 `pi:start` 也就永远不会被调用（没有会话 = 没有越界可能）。
 *
 * ## 三种状态，一个组件
 *
 *   · needsClaim   老用户升级 → "认领本机数据"（workspaceKey 固定 local，
 *                  现有会话原地可见）。**不能显示成"新建账户"** ——
 *                  那会让用户以为历史数据没了，然后真的去新建一个空目录。
 *   · 有账户       锁屏页：头像列表 + 密码框（预选上次登录的人）
 *   · 无账户       首次安装：创建本机账户
 *
 * ## 密码规则只在主进程有一份
 *
 * 前端不自己写"至少 8 位"这类判断，而是问主进程（`checkAccountPassword`）。
 * 两处各写一份必然漂移，漂移的症状是「前端说可以、后端拒绝」——
 * 用户完全无从判断该改哪里。
 */

import { useCallback, useEffect, useState } from "react";
import type { AccountState, AccountSummary } from "./bridge";
import { CortexAvatar } from "./CortexAvatar";
import { CredentialSetup } from "./CredentialSetup";

type Mode = "loading" | "claim" | "create" | "login" | "switch";

export function LoginGate({ children }: { children: React.ReactNode }) {
  const b = window.cerebro;
  const [state, setState] = useState<AccountState | null>(null);
  const [mode, setMode] = useState<Mode>("loading");
  const [selected, setSelected] = useState<string>("");
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** 未登录时由本组件自己"解锁"：主进程已经登录了，这里只放行渲染。 */
  const [unlocked, setUnlocked] = useState(false);

  const refresh = useCallback(async (): Promise<AccountState | null> => {
    if (!b?.accountState) return null;
    const s = await b.accountState();
    setState(s);
    /*
     * 已在主进程登录（正常启动）→ 直接放行，不弹锁屏。
     * 这一条必须保留：否则每次启动都要重新输密码，本地工具没人受得了。
     */
    /*
     * 企业租户部署：身份来自租户目录，本来就没有"本机多账户"这回事，
     * 直接放行。不认这条会让企业部署被登录门挡在门外。
     */
    if (s.tenantMode) setUnlocked(true);
    if (s.activeUserId) setUnlocked(true);
    setMode(prev => (prev === "loading" ? (s.needsClaim ? "claim" : s.users.length ? "login" : "create") : prev));
    setSelected(prev => {
      if (prev) return prev;
      return s.lastUserId || s.users[0]?.id || "";
    });
    return s;
  }, [b]);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      if (!r.ok) {
        setError(r.error ?? "操作失败");
        return false;
      }
      setPw(""); setPw2("");
      /*
       * 放行判据以**重新读回来的** activeUserId 为准，而不是"操作成功了"。
       *
       * 踩过的坑：这里原先直接 setUnlocked(true)，但紧接着的 refresh()
       * 会用刚读到的 state 重渲染 —— 而 React 的批量更新让那次刷新拿到
       * 的仍是"操作前"的快照，unlocked 被后续渲染覆盖回 false，
       * 症状是认领成功了却仍停在登录门、主界面永不挂载（会话列表永远空）。
       * 用服务端返回值确认"确实已登录"，才不会被渲染时序骗到。
       */
      const after = await refresh();
      if (!after?.activeUserId) {
        setError("已创建账户但未能自动登录，请手动登录一次");
        return false;
      }
      setUnlocked(true);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submitCreate = async () => {
    if (name.trim().length === 0) { setError("请填写名字"); return; }
    if (pw !== pw2) { setError("两次输入的密码不一致"); return; }
    /* 规则问主进程，不在前端复制一份 */
    const check = await b!.checkAccountPassword(pw);
    if (check.error) { setError(check.error); return; }
    await run(() => b!.createAccount({ name: name.trim(), password: pw }));
  };

  const submitClaim = async () => {
    if (name.trim().length === 0) { setError("请填写名字"); return; }
    if (pw !== pw2) { setError("两次输入的密码不一致"); return; }
    const check = await b!.checkAccountPassword(pw);
    if (check.error) { setError(check.error); return; }
    await run(() => b!.claimAccount({ name: name.trim(), password: pw }));
  };

  const submitLogin = async () => {
    if (!selected) { setError("请选择账户"); return; }
    if (!pw) { setError("请输入密码"); return; }
    await run(() => b!.loginAccount({ id: selected, password: pw }));
  };

  /* 主进程已登录 = 账户门已开。这里是"记住我"的等价物：本机账户本身就是可信的。 */
  const accountOpen = unlocked && (state?.activeUserId || state?.tenantMode);
  if (accountOpen) {
    /*
     * 账户门之后是凭据门。用独立的子组件（`CredentialGate`）包一层，
     * 而不是在这个组件里塞一堆凭据状态 —— 两者关注点完全不同，
     * 混在一起会让"登录流程"和"配置流程"的状态互相干扰。
     */
    return (
      <CredentialGate>
        {children}
      </CredentialGate>
    );
  }

  if (!state) {
    return (
      <div className="login-gate">
        <div className="login-card"><p className="muted-text">正在读取账户…</p></div>
      </div>
    );
  }

  const current = state.users.find(u => u.id === selected) ?? state.users[0];

  return (
    <div className="login-gate">
      <div className="login-card">
        <div className="login-brand">
          <CortexAvatar size={56} />
          <div>
            <h1>Cortex</h1>
            <p className="muted-text">
              {mode === "claim"
                ? "检测到本机已有数据，请先认领"
                : mode === "create"
                  ? "创建本机账户，数据只存在这台电脑上"
                  : mode === "switch"
                    ? "切换账户"
                    : "本机账户"}
            </p>
          </div>
        </div>

        {mode === "claim" && (
          <>
            <p className="login-note">
              这台电脑上已有 Cortex 的会话与记忆。认领后它们会**原地**归到这个账户下，
              不会搬动任何文件；目录名保持 <code>{state.workspaceRoot.split("/").pop()}/local</code>。
            </p>
            <label className="login-field">
              <span>你的名字</span>
              <input autoFocus value={name} onChange={e => setName(e.target.value)} disabled={busy} placeholder="显示在左下角" />
            </label>
            <label className="login-field">
              <span>设一个密码</span>
              <input type="password" value={pw} onChange={e => setPw(e.target.value)} disabled={busy} placeholder="至少 8 位" />
            </label>
            <label className="login-field">
              <span>再输一次</span>
              <input type="password" value={pw2} onChange={e => setPw2(e.target.value)} disabled={busy}
                onKeyDown={e => { if (e.key === "Enter") void submitClaim(); }} />
            </label>
            {error && <p className="login-error">{error}</p>}
            <button className="primary-button login-submit" disabled={busy} onClick={() => void submitClaim()}>
              {busy ? "认领中…" : "认领本机数据"}
            </button>
            <p className="login-foot muted-text">
              认领后忘了密码就打不开这些数据。本地账户没有"找回密码"服务，请记牢或写下来。
            </p>
          </>
        )}

        {mode === "create" && (
          <>
            <label className="login-field">
              <span>你的名字</span>
              <input autoFocus value={name} onChange={e => setName(e.target.value)} disabled={busy} placeholder="显示在左下角" />
            </label>
            <label className="login-field">
              <span>设一个密码</span>
              <input type="password" value={pw} onChange={e => setPw(e.target.value)} disabled={busy} placeholder="至少 8 位" />
            </label>
            <label className="login-field">
              <span>再输一次</span>
              <input type="password" value={pw2} onChange={e => setPw2(e.target.value)} disabled={busy}
                onKeyDown={e => { if (e.key === "Enter") void submitCreate(); }} />
            </label>
            {error && <p className="login-error">{error}</p>}
            <button className="primary-button login-submit" disabled={busy} onClick={() => void submitCreate()}>
              {busy ? "创建中…" : "创建并进入"}
            </button>
            <p className="login-foot muted-text">
              密码只存在本机（加盐哈希），不上传。忘了密码就打不开这个账户的数据。
            </p>
          </>
        )}

        {(mode === "login" || mode === "switch") && (
          <>
            {state.users.length > 1 && (
              <div className="login-users">
                {state.users.map((u: AccountSummary) => (
                  <button
                    key={u.id}
                    className={`login-user ${u.id === current?.id ? "active" : ""}`}
                    onClick={() => { setSelected(u.id); setPw(""); setError(""); }}
                    disabled={busy}
                  >
                    <span className="login-user-avatar">{u.name.slice(0, 1)}</span>
                    <span className="login-user-name">{u.name}</span>
                  </button>
                ))}
              </div>
            )}
            <label className="login-field">
              <span>{current ? `${current.name} 的密码` : "密码"}</span>
              <input type="password" autoFocus value={pw} onChange={e => setPw(e.target.value)} disabled={busy}
                placeholder="输入密码解锁"
                onKeyDown={e => { if (e.key === "Enter") void submitLogin(); }} />
            </label>
            {error && <p className="login-error">{error}</p>}
            <button className="primary-button login-submit" disabled={busy || !current} onClick={() => void submitLogin()}>
              {busy ? "验证中…" : "进入 Cortex"}
            </button>
            <div className="login-links">
              <button className="link-button" disabled={busy}
                onClick={() => { setMode("create"); setName(""); setPw(""); setPw2(""); setError(""); }}>
                新建账户
              </button>
              {state.migratedFrom === "single-user" && (
                <span className="muted-text">数据目录：local（升级前已有数据）</span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * 凭据门 —— 没有可用模型配置时先引导填写。
 *
 * ## 判定一次就够，但要能重判
 *
 * 挂载时问一次主进程（不探测，避免冷启动多等一个 RTT）。
 * 用户在向导里保存成功后不需要重判 —— 直接放行，因为保存链路
 * 已经验证过四项齐全（`onSave` 返回 true 才走这一步）。
 *
 * 跳过则记住"本次运行已跳过"，避免存储层反复弹。用 sessionStorage
 * 而不是 localStorage：下次启动仍要提醒一次，但不该在本次运行里反复打断。
 */
const SKIP_KEY = "cortex:setup-skipped";

function CredentialGate({ children }: { children: React.ReactNode }) {
  const b = window.cerebro;
  const [checking, setChecking] = useState(true);
  const [needSetup, setNeedSetup] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      let skipped = false;
      try { skipped = sessionStorage.getItem(SKIP_KEY) === "1"; } catch { /* 隐私模式 */ }
      if (skipped) { if (alive) setChecking(false); return; }
      const r = await b?.credentialStatus?.().catch(() => null);
      if (!alive) return;
      setChecking(false);
      if (!r) return;
      /*
       * 就地判，而不是 import 主进程的 shouldShowSetup ——
       * 渲染层不能 import 主进程模块（会把 Node 依赖拖进浏览器包）。
       * 规则很短，重复一份并在门禁里断言与主进程一致。
       */
      setNeedSetup(r.status.kind === "no-gateway" || r.status.kind === "partial-gateway");
    })();
    return () => { alive = false; };
  }, [b]);

  const save = useCallback(
    async (cfg: { baseUrl: string; apiKey: string; model: string; providerId: string; api: "openai-completions" | "anthropic-messages" }) => {
      const next = await b?.saveSettings?.({ gateway: cfg }).catch(() => null);
      if (!next) return false;
      setNeedSetup(false);
      return true;
    },
    [b],
  );

  const skip = useCallback(() => {
    try { sessionStorage.setItem(SKIP_KEY, "1"); } catch { /* 隐私模式 */ }
    setNeedSetup(false);
  }, []);

  if (checking) {
    return (
      <div className="login-gate">
        <div className="login-card"><p className="muted-text">正在检查模型凭据…</p></div>
      </div>
    );
  }
  if (needSetup) return <CredentialSetup onSave={save} onSkip={skip} />;
  return <>{children}</>;
}
