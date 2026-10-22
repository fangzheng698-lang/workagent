/**
 * Cortex 机器人头像 —— 对齐参考图的「泡芙」造型。
 *
 * 参考图特征（2026-10-22 用户提供）：
 *   · 头是**扁椭圆**（宽 > 高，几乎占满画布），不是方圆角矩形
 *   · 眼睛是**向上弯的笑眼弧线**（^ ^），不是圆点也不是竖条 —— 这是
 *     整个表情的灵魂，弧线一弯，机器人就在笑
 *   · 没有嘴巴（笑眼已经把情绪说完了，加嘴反而画蛇添足）
 *   · 面罩是宽扁圆角矩形，深蓝，占脸的中下部
 *   · 耳朵小而圆，天线短、顶球小
 *   · 整体低饱和：白壳淡蓝渐变，无强烈描边
 */
import { useId } from "react";

export function CortexAvatar({ size = 32 }: { size?: number }) {
  const uid = useId().replace(/:/g, "");
  const shell = `cx-shell-${uid}`;
  const visor = `cx-visor-${uid}`;
  const ant = `cx-ant-${uid}`;

  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden>
      <defs>
        <linearGradient id={shell} x1="14" y1="10" x2="36" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="0.6" stopColor="#f2f7ff" />
          <stop offset="1" stopColor="#dbe7ff" />
        </linearGradient>
        <linearGradient id={visor} x1="24" y1="16" x2="24" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#1d3260" />
          <stop offset="1" stopColor="#0e1a38" />
        </linearGradient>
        <linearGradient id={ant} x1="24" y1="1.5" x2="24" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#7ea9ff" />
          <stop offset="1" stopColor="#4d79f5" />
        </linearGradient>
      </defs>

      {/* 天线：短杆 + 小球 */}
      <rect x="23.2" y="6.6" width="1.6" height="4.6" rx="0.8" fill={`url(#${ant})`} />
      <circle cx="24" cy="5.2" r="2.3" fill={`url(#${ant})`} />

      {/* 两侧耳朵：小圆胶囊 */}
      <rect x="2" y="20.6" width="4.2" height="8.8" rx="2.1" fill="#b9cdf8" />
      <rect x="41.8" y="20.6" width="4.2" height="8.8" rx="2.1" fill="#b9cdf8" />

      {/* 头壳：扁椭圆（宽 39.6 > 高 31.6，rx 15.8 ≈ 半高 → 泡芙感） */}
      <rect
        x="4.2" y="10.4" width="39.6" height="31.6" rx="15.8"
        fill={`url(#${shell})`} stroke="#cddcf9" strokeWidth="1"
      />
      {/* 顶部高光：球面受光 */}
      <ellipse cx="18.5" cy="15.2" rx="8" ry="3.2" fill="#ffffff" opacity="0.85" />

      {/* 面罩：宽扁圆角矩形 */}
      <rect x="9.8" y="17.6" width="28.4" height="17.8" rx="8.9" fill={`url(#${visor})`} />

      {
        /* 笑眼：两道向上弯的弧（^ ^）—— 参考图的灵魂细节。
           stroke 用圆头粗线，弧度让"眼尾上扬"，比圆点/竖条都更"在笑"。 */
      }
      <path
        d="M16.6 26.4 q2.2 -3.6 4.4 0"
        stroke="#66c2ff" strokeWidth="2.7" strokeLinecap="round" fill="none"
      />
      <path
        d="M27 26.4 q2.2 -3.6 4.4 0"
        stroke="#66c2ff" strokeWidth="2.7" strokeLinecap="round" fill="none"
      />

      {/* 腮红：参考图里几乎不可见，只留极淡一点暖意 */}
      <ellipse cx="13.6" cy="29" rx="1.7" ry="1.1" fill="#ffb9c8" opacity="0.3" />
      <ellipse cx="34.4" cy="29" rx="1.7" ry="1.1" fill="#ffb9c8" opacity="0.3" />
    </svg>
  );
}
