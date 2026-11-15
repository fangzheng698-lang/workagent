/**
 * 侧栏开关。一体形状：实心侧栏轨 + 圆角内容窗，没有箭头。
 * 16px 下 lucide 的外框/分割线/折线会挤成线稿，所以不用。
 * side=left 用在左侧导航；side=right 用在右上角执行面板，形状镜像。
 */
export function SidebarToggleIcon({
  side = "left",
  size = 16,
}: {
  side?: "left" | "right";
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={side === "right" ? { transform: "scaleX(-1)" } : undefined}
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M4.15 2.55h7.7c1.16 0 2.1.94 2.1 2.1v6.7c0 1.16-.94 2.1-2.1 2.1h-7.7c-1.16 0-2.1-.94-2.1-2.1v-6.7c0-1.16.94-2.1 2.1-2.1zm2.05 1.15v8.6h5.65c.52 0 .95-.43.95-.95v-6.7c0-.52-.43-.95-.95-.95H6.2z"
      />
    </svg>
  );
}
