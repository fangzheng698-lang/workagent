/**
 * 右侧栏哪些页常驻，哪些必须点开才出现。
 *
 * 对话信息和专家信息一直在。文件、预览、浏览器、终端、变更
 * 都是按需标签：没打开就不占栏头。预览没有页面时不能点开。
 */

export type PinnedPanel = "conv" | "expert";
export type ExtraPanel = "file" | "preview" | "browser" | "terminal" | "changes";
export type PanelTab = PinnedPanel | ExtraPanel;

export const PINNED_PANELS: PinnedPanel[] = ["conv", "expert"];

export const EXTRA_PANELS: Array<{
  id: ExtraPanel;
  label: string;
  hint: string;
}> = [
  { id: "file", label: "文件", hint: "选择文件，或从工作区打开" },
  { id: "preview", label: "预览", hint: "看对话里出现的本地页面" },
  { id: "browser", label: "浏览器", hint: "在这一栏里打开网页" },
  { id: "terminal", label: "终端", hint: "在当前工作区里敲命令" },
  { id: "changes", label: "变更", hint: "看工作区相对 git 的改动" },
];

export function isExtraPanel(id: string): id is ExtraPanel {
  return EXTRA_PANELS.some((item) => item.id === id);
}

/**
 * 点加号里的一项。
 *
 * 已经打开的再点一次，只切过去，不重复开标签。
 * 预览没有页面时拒绝，调用方要显示原因，不能假装打开了。
 */
export function openExtra(
  open: ExtraPanel[],
  id: ExtraPanel,
  opts?: { previewReady?: boolean },
): { open: ExtraPanel[]; active: PanelTab; error?: string } {
  if (id === "preview" && !opts?.previewReady) {
    return { open, active: "conv", error: "还没有可预览的页面" };
  }
  if (open.includes(id)) return { open, active: id };
  return { open: [...open, id], active: id };
}

/** 关掉按需标签。关掉的如果正是当前页，回到对话信息。 */
export function closeExtra(open: ExtraPanel[], id: ExtraPanel, active: PanelTab): {
  open: ExtraPanel[];
  active: PanelTab;
} {
  const next = open.filter((item) => item !== id);
  return { open: next, active: active === id ? "conv" : active };
}
