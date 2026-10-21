import { Check, ShieldAlert } from "lucide-react";
import { TOOLS } from "../data";
import { EmptyState, ToolIcon } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 工具箱。
 *
 * 连上运行时后，列表来自 Pi 的真实注册表（`getAllTools()`），
 * active 开关直接调 `setActiveToolsByName()` —— 关掉就真的从模型视野里移除。
 * 切换后以主进程回读的名单为准，不假设"点一下就一定生效"。
 *
 * 未连上时降级到 Pi 的内置工具清单（这是 Pi 真实具备的工具，不是演示数据），
 * 并明确标注"未连接"。
 */
export default function ToolsPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const live = rt.snapshot?.tools ?? [];
  const connected = rt.conn === "ready" && live.length > 0;

  const toggle = async (name: string, on: boolean) => {
    const next = live.filter((t) => t.name !== name).map((t) => t.name);
    const wanted = on ? [...next, name] : next;
    const r = await rt.setTools(wanted);
    if (r.ok) notify(`已生效：${r.active.length} 个工具（${r.active.join(", ") || "无"}）`);
    else notify(`切换失败：${r.error}`);
  };

  return (
    <section className="content-page" data-page="tools">
      <div className="content-title">
        <div>
          <h2>工具箱</h2>
          <p>{connected ? "Cortex 注册表中的真实工具；开关直接改模型的工具视野" : "Cortex 的内置工具清单（运行时未连接，开关暂不可用）"}</p>
        </div>
      </div>

      <div className="notice">
        <ShieldAlert size={18} />
        <span>
          文件类工具（read / write / edit / ls / grep / find）的路径由 <code>tool_call</code> 事件
          就地改写并约束在会话目录内，越界直接拦截。<b>bash / powershell 不在此列</b> ——
          命令字符串不受路径约束，可触达本机任意路径 ——
          因此在「部分信任」下它们会被<b>直接阻断</b>（不是弹窗确认，是真的不执行）。
        </span>
      </div>

      {!connected && (
        <EmptyState title="运行时未连接" hint="下面列出的是 Cortex 的内置工具；连上后可看到扩展/MCP 注册的工具并实时开关。" />
      )}

      <div className="tool-grid">
        {(connected ? live : TOOLS.map((t) => ({
          name: t.id,
          description: t.desc,
          active: false,
          isolated: t.isolated,
          calls: 0,
          source: "builtin",
        }))).map((t) => {
          const isolated = connected ? t.isolated : TOOLS.find((x) => x.id === t.name)?.isolated ?? false;
          const desc = connected ? t.description : TOOLS.find((x) => x.id === t.name)?.desc ?? "";
          return (
            <article className={`tool-card ${connected && t.active ? "on" : ""}`} key={t.name}>
              <div className={`tool-symbol ${!isolated ? "danger" : ""}`}><ToolIcon id={t.name} size={18} /></div>
              <div>
                <h3>{t.name}</h3>
                <p>{desc}</p>
                <div className="tool-meta">
                  <code>{t.name}</code>
                  {connected && <span>调用 {t.calls} 次</span>}
                  <span className="muted-text">来源 {t.source}</span>
                </div>
              </div>
              <div className="tool-card-side">
                <span className={`tag ${isolated ? "" : "danger"}`}>{isolated ? "已隔离" : "未隔离"}</span>
                {connected && (
                  <button className={`switch ${t.active ? "on" : ""}`} onClick={() => void toggle(t.name, !t.active)}
                    title={t.active ? "从模型视野移除" : "加回模型视野"}>
                    {t.active ? <><Check size={12} /> 已启用</> : "已停用"}
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
