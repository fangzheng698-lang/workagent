/**
 * 右侧栏「最大化预览」。
 *
 * 两支对向的对角箭头，中间断开。一支指向右上，一支指向左下。
 * 这是展开/还原共用的图标，不再用单箭头，也不画成折角方框。
 */
export function PanelExpandIcon({
  size = 15,
}: {
  expanded?: boolean;
  size?: number;
}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M9.2 2.6H13.4V6.8M13.1 2.9 9.2 6.8M6.8 13.4H2.6V9.2M2.9 13.1 6.8 9.2"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
