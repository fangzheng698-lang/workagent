/**
 * Cortex 头像 —— 直接用用户给的机器人图（2026-10-26）。
 *
 * ## 为什么不再画 SVG
 *
 * 前三版都是手绘矢量（泡芙头、笑眼、白壳…），越画越走形 —— 用户的原话是
 * "非要再设计，越设计越难看"。手绘矢量适合**抽象符号**（图标系统里那些
 * 几何形），不适合还原一张有材质、有反光、有玻璃透光的渲染图。
 *
 * 所以这里就用那张图本身：把机器人从浅蓝白背景里抠出来（按颜色距离做软
 * 透明，保留玻璃高光与青眼），缩到 320×320 透明 PNG，圆形遮罩放哪都成立。
 *
 * ## 为什么固定 320px
 *
 * 最大显示 92px（首页底座），3 倍屏需要 276px；取 320 留够余量。
 */
import robotUrl from "./assets/cortex-robot.png";

export function CortexAvatar({ size = 32 }: { size?: number }) {
  return (
    <img
      className="cortex-avatar"
      src={robotUrl}
      width={size}
      height={size}
      alt=""
      draggable={false}
    />
  );
}
