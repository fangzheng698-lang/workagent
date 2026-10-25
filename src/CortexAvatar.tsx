/**
 * Cortex 头像 —— 直接用用户给的机器人图（2026-10-26）。
 *
 * ## 为什么不再画 SVG
 *
 * 前三版都是手绘矢量（泡芙头、笑眼、白壳…），越画越走形 —— 用户的原话是
 * "非要再设计，越设计越难看"。手绘矢量适合**抽象符号**（图标系统里那些
 * 几何形），不适合还原一张有材质、有反光、有橙白配色的 3D 渲染图：
 * 塑料高光、玻璃面罩的透光、透明身体的折射，这些用路径堆不出来。
 *
 * 所以这里就用那张图本身：裁到「头 + 上半身」，圆形遮罩
 * （`src/assets/cortex-robot.png`，320×320，圆外透明）。头像本来就是个
 * 圆形位，裁成圆之后放哪都成立 —— 20px 的检查器、58px 的欢迎页，同一张脸。
 *
 * ## 为什么固定 320px
 *
 * 最大显示 58px（欢迎页），3 倍屏需要 174px；取 320 留够余量。再往上
 * 只是白占体积（PNG 从 320 到 512 体积翻倍，高分屏上也看不出差别）。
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
