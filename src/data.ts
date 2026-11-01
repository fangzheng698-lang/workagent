/**
 * Cerebro Desktop 的类型与静态登记表。
 *
 * 一条铁律：这里的每一项都必须是 Pi / cerebro-pi **真实具备**的能力。
 * 不存在的功能不画 —— 画了就等于给用户一个错误的心智模型。
 *
 * 第二条：**不放演示数据**。
 * 之前这里躺着 TASKS / SESSION_TREE / RECENTS / FILE_TREE 四组假数据，
 * 任务中心、会话树、侧边栏都是拿它们渲染的 —— 页面看着很满，实际一条真的都没有。
 * 现在这些页面全部改从运行时快照取数；没有运行时就是空态 + 原因。
 */

/**
 * 注意：项目**不是**一个 Page。对齐 WorkBuddy 的交互：项目（工作空间）
 * 从首页输入框下方的「选择工作空间」弹层进入，不占主导航 —— 它是
 * 会话的归属维度，不是与"对话/任务"并列的一种功能页。
 */
/**
 * 主导航只留三页。
 *
 * 会话树 / 任务中心 / 工作区 不再是 Page：它们是当前对话的附属视图，
 * 从对话页右上角抽屉打开。留在这个联合类型里，导航和路由就会把它们
 * 当成和「新建任务」同级的功能 —— 那正是要收掉的。
 */
export type Page = "新建任务" | "专家·工具·技能" | "设置" | "定时任务";

/** 信任级别：对应 bash 准入与写入策略。 */
export type TrustLevel = "partial" | "full";

/** 工具能力登记表 —— Pi 的内置工具。运行时连上后以快照里的真实工具为准。 */
export interface ToolInfo {
  id: string;
  name: string;
  desc: string;
  /** true = 路径受会话目录约束；false = 可触达本机任意路径 */
  isolated: boolean;
  danger?: boolean;
}

/**
 * Pi 的内置工具清单。
 *
 * 仅在**运行时未连接**时用于说明"Pi 具备哪些工具"。一旦连上，工具箱页面
 * 改用快照里的真实列表（含 MCP / 扩展注册的工具），这张表就不再参与渲染。
 */
export const TOOLS: ToolInfo[] = [
  { id: "read", name: "读取文件", desc: "读取会话工作区内的文件，支持图片与偏移读取", isolated: true },
  { id: "write", name: "写入文件", desc: "创建或整体覆盖文件内容", isolated: true },
  { id: "edit", name: "编辑文件", desc: "按精确匹配做局部替换，避免整文件重写", isolated: true },
  { id: "ls", name: "列目录", desc: "列出目录条目与类型", isolated: true },
  { id: "grep", name: "内容搜索", desc: "基于 ripgrep 的全文搜索，支持上下文行", isolated: true },
  { id: "find", name: "文件查找", desc: "按 glob 模式定位文件路径", isolated: true },
  { id: "bash", name: "终端命令", desc: "执行 shell 命令。不受会话目录约束", isolated: false, danger: true },
  { id: "powershell", name: "PowerShell", desc: "Windows 下的命令执行。不受会话目录约束", isolated: false, danger: true },
];

/** 会话工作区的文件树（IPC cerebro:filetree 的真实结构）。 */
export interface FileNode {
  name: string;
  kind: "dir" | "file";
  size?: number;
  children?: FileNode[];
}

/** 首页能力说明 —— 每一条都对应一个已接通的真实能力。 */
export const CAPABILITY_LIST = [
  { id: "fork", label: "会话树 fork", detail: "getUserMessagesForForking / navigateTree（Cortex 原生）" },
  { id: "compact", label: "上下文压缩", detail: "getContextUsage + compact（Cortex 原生）" },
  { id: "exec", label: "代码执行", detail: "bash 在完全信任下可用，部分信任下真阻断" },
  { id: "isolate", label: "文件级隔离", detail: "tool_call 就地改写 input.path，越界拦截" },
  { id: "trace", label: "证据链", detail: "每次工具调用落 .cerebro/trace.jsonl" },
];
