/**
 * 扩展页：MCP 服务器 + 技能（skills）。
 *
 * ## 为什么这两件事放一页
 *
 * 它们都是"给 agent 加外部能力"的入口，用户的决策方式相同：
 * 现在有什么、开没开、怎么加。分成两页会让"我到底能扩展什么"更碎。
 *
 * ## 数据来源
 *
 * MCP 读 agentDir/mcp.json（Pi 真实会连的那份）；skills 读资源加载器的
 * 扫描结果（项目 .pi/skills + 用户 agentDir/skills）。两者都不是我们编的。
 */
import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Check, FolderOpen, Plug, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";
import type { McpServerInfo, SkillInfo } from "../bridge";

export default function ExtensionsPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpPath, setMcpPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: "", kind: "stdio" as "stdio" | "http", command: "", args: "", url: "" });

  const reload = useCallback(async () => {
    setBusy(true);
    const [s, sk, p] = await Promise.all([rt.mcpServers(), rt.skills(), rt.mcpConfigPath()]);
    setServers(s);
    setSkills(sk);
    setMcpPath(p);
    setBusy(false);
  }, [rt]);

  useEffect(() => { void reload(); }, [reload]);

  const save = async (name: string, cfg: unknown | null) => {
    const r = await rt.saveMcpServer(name, cfg);
    if (r.ok) {
      notify(cfg === null ? `已删除 ${name}` : `已保存 ${name}`);
      await reload();
    } else {
      notify(`保存失败：${r.error}`);
    }
  };

  const submitDraft = async () => {
    const name = draft.name.trim();
    if (!name) { notify("先填个名字"); return; }
    const cfg = draft.kind === "http"
      ? { url: draft.url.trim() }
      : { command: draft.command.trim(), args: draft.args.trim() ? draft.args.trim().split(/\s+/) : [] };
    await save(name, cfg);
    setAdding(false);
    setDraft({ name: "", kind: "stdio", command: "", args: "", url: "" });
  };

  return (
    <section className="content-page" data-page="extensions">
      <div className="content-title">
        <div>
          <h2>扩展</h2>
          <p>MCP 服务器与技能 —— 都是 Cortex 运行时真实加载的东西</p>
        </div>
        <button className="secondary-button" disabled={busy} onClick={() => void reload()}>
          <RefreshCw size={14} className={busy ? "spin" : ""} /> 重新扫描
        </button>
      </div>

      {/* ── MCP ── */}
      <div className="panel">
        <div className="panel-head">
          <div><b><Plug size={14} /> MCP 服务器</b><span>配置文件：{mcpPath || "未就绪"}</span></div>
          <div className="panel-actions">
            <button className="secondary-button" onClick={() => setAdding(!adding)}>
              <Plus size={14} /> 添加
            </button>
            <button className="secondary-button" disabled={!mcpPath} onClick={() => void rt.openPath(mcpPath)}>
              <FolderOpen size={14} /> 打开配置
            </button>
          </div>
        </div>

        {adding && (
          <div className="mcp-form">
            <div className="mcp-row">
              <label>名称</label>
              <input value={draft.name} placeholder="filesystem" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="mcp-row">
              <label>类型</label>
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as "stdio" | "http" })}>
                <option value="stdio">stdio（本地进程）</option>
                <option value="http">http（远程服务）</option>
              </select>
            </div>
            {draft.kind === "stdio" ? (
              <>
                <div className="mcp-row">
                  <label>命令</label>
                  <input value={draft.command} placeholder="npx" onChange={(e) => setDraft({ ...draft, command: e.target.value })} />
                </div>
                <div className="mcp-row">
                  <label>参数</label>
                  <input value={draft.args} placeholder="-y @modelcontextprotocol/server-filesystem /tmp" onChange={(e) => setDraft({ ...draft, args: e.target.value })} />
                </div>
              </>
            ) : (
              <div className="mcp-row">
                <label>URL</label>
                <input value={draft.url} placeholder="https://example.com/mcp" onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
              </div>
            )}
            <div className="mcp-form-actions">
              <button className="secondary-button" onClick={() => setAdding(false)}>取消</button>
              <button className="primary-button" onClick={() => void submitDraft()}>保存</button>
            </div>
            <p className="form-note">
              新增后需要重开会话才生效 —— MCP 连接发生在会话启动时，不是热插拔。
            </p>
          </div>
        )}

        {servers.length === 0 ? (
          <EmptyState
            title="还没有 MCP 服务器"
            hint="MCP 让 agent 能接入外部系统（数据库、浏览器、内部 API）。点「添加」或直接编辑 mcp.json。"
          />
        ) : (
          <div className="mcp-list">
            {servers.map((s) => (
              <div className={`mcp-item ${s.error ? "bad" : ""}`} key={s.name}>
                <div className="mcp-main">
                  <b>{s.name}</b>
                  <code title={s.target}>{s.target || "（无可执行目标）"}</code>
                </div>
                <div className="mcp-meta">
                  <span className="tag">{s.kind}</span>
                  <span className="tag">{s.exposure}</span>
                  {s.error
                    ? <span className="tag danger" title={s.error}><AlertCircle size={11} /> 配置有误</span>
                    : <span className="tag ok"><Check size={11} /> 已配置</span>}
                </div>
                <button className="icon-button danger" title="删除" onClick={() => void save(s.name, null)}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Skills ── */}
      <div className="panel">
        <div className="panel-head">
          <div><b><Sparkles size={14} /> 技能</b><span>放在 .pi/skills 或 agentDir/skills 下的 SKILL.md</span></div>
        </div>
        {skills.length === 0 ? (
          <EmptyState
            title="还没有技能"
            hint="技能是一份带 frontmatter 的 SKILL.md，写明用途和步骤。放进去后输入框敲 / 就能调用。"
          />
        ) : (
          <div className="skill-list">
            {skills.map((s) => (
              <div className="skill-item" key={s.name}>
                <div>
                  <b>{s.name}</b>
                  <span>{s.description || "（无描述）"}</span>
                </div>
                <div className="skill-meta">
                  {!s.modelMayInvoke && <span className="tag">仅手动调用</span>}
                  <button className="icon-button" title={s.file} onClick={() => void rt.openPath(s.file)}>
                    <FolderOpen size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
