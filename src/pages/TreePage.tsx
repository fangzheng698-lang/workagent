import { useState } from "react";
import { GitBranch, RefreshCw } from "lucide-react";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 会话树。
 *
 * 之前这里画的是一棵硬编码的假树。现在只渲染 Pi 真实返回的 fork 点
 * （`getUserMessagesForForking()`），跳转走 `navigateTree()` ——
 * 列表里有什么，就能跳到哪；列表为空就明说"还没有可 fork 的用户消息"。
 */
export default function TreePage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [navigating, setNavigating] = useState("");
  const points = rt.snapshot?.forkPoints ?? [];
  const session = rt.snapshot?.session ?? null;

  const navigate = async (entryId: string) => {
    setNavigating(entryId);
    const r = await window.cerebro?.navigate(entryId);
    notify(r?.ok ? `已跳转到 ${entryId.slice(0, 8)}…（Cortex 已重建上下文）` : `跳转失败：${r?.error ?? "无桥接"}`);
    await rt.refresh();
    setNavigating("");
  };

  const rename = async (name: string) => {
    await window.cerebro?.setSessionName(name);
    await rt.refresh();
  };

  return (
    <section className="content-page" data-page="tree">
      <div className="content-title">
        <div>
          <h2>会话树</h2>
          <p>Cortex 原生 fork / navigateTree，分支共享前缀上下文</p>
        </div>
        <button className="secondary-button" onClick={() => void rt.refresh()}>
          <RefreshCw size={15} /> 刷新 fork 点
        </button>
      </div>

      <div className="tree-layout">
        <div className="tree-card">
          <div className="phead">可 fork 的用户消息（真实）</div>
          {rt.conn !== "ready" ? (
            <EmptyState title="运行时未就绪" hint="连上 Cortex 之后这里才会出现真实的 fork 点。" />
          ) : points.length === 0 ? (
            <EmptyState title="还没有可 fork 的用户消息" hint="先在对话里发一条消息，它就会成为第一个分叉点。" />
          ) : (
            points.map((p, i) => (
              <div className="fork-row" key={p.entryId}>
                <span className="fork-index">{i + 1}</span>
                <div className="fork-body">
                  <span className="fork-text">{p.text.slice(0, 160) || "(空消息)"}</span>
                  <code className="fork-id">{p.entryId}</code>
                </div>
                <button className="secondary-button small"
                  disabled={navigating === p.entryId}
                  onClick={() => void navigate(p.entryId)}>
                  <GitBranch size={13} /> {navigating === p.entryId ? "跳转中" : "跳转"}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="tree-side">
          <div className="pcard">
            <div className="phead">当前会话</div>
            {session ? (
              <>
                <div className="mini-row"><span>session id</span><code>{session.id.slice(0, 12)}…</code></div>
                <div className="mini-row">
                  <span>名称</span>
                  <input className="inline-input" defaultValue={session.name ?? ""}
                    placeholder="未命名"
                    onBlur={(e) => void rename(e.target.value)} />
                </div>
                <div className="mini-row"><span>会话文件</span><code title={session.file}>{session.file ? "已落盘" : "未持久化"}</code></div>
              </>
            ) : (
              <EmptyState title="会话未创建" hint="Cortex 未启动，暂无会话对象。" />
            )}
          </div>

          <div className="pcard">
            <div className="phead">分支说明</div>
            <p className="muted-text">
              分支不是复制对话，而是共享同一前缀上下文的分叉。跳转后 Cortex 会重建到该节点
              的上下文；若勾选 summarize，被放弃的分支会被摘要保留。
            </p>
          </div>

          <div className="pcard">
            <div className="phead">会话统计（实时）</div>
            <div className="mini-row"><span>用户消息</span><b>{rt.snapshot?.stats?.userMessages ?? 0}</b></div>
            <div className="mini-row"><span>助手消息</span><b>{rt.snapshot?.stats?.assistantMessages ?? 0}</b></div>
            <div className="mini-row"><span>工具调用</span><b>{rt.snapshot?.stats?.toolCalls ?? 0}</b></div>
            <div className="mini-row"><span>工具结果</span><b>{rt.snapshot?.stats?.toolResults ?? 0}</b></div>
            <div className="mini-row"><span>累计 token</span><b>{rt.snapshot?.stats?.tokens.total ?? 0}</b></div>
          </div>
        </div>
      </div>
    </section>
  );
}
