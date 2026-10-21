/**
 * Cortex 机器人头像 —— 对照产品参考图手绘的 SVG（圆头 + 深色面罩 + 发光眼睛）。
 *
 * 为什么不用 lucide 的 Bot：那是方框机器人线稿，放在欢迎页 C 位太单薄；
 * 参考图的是一个有体量的吉祥物（白壳圆头、深蓝面罩、两只发光的眼睛）。
 * 这里的形状全部用圆角矩形/圆拼出来，不依赖外部资源，缩放到 14~36px 都清晰。
 */
export function CortexAvatar({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden>
      <defs>
        <linearGradient id="cx-shell" x1="8" y1="10" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#dfe9ff" />
        </linearGradient>
        <linearGradient id="cx-antenna" x1="24" y1="1" x2="24" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#6f9bff" />
          <stop offset="1" stopColor="#4d79f5" />
        </linearGradient>
      </defs>

      {/* 天线：杆 + 顶部小球 */}
      <rect x="22.9" y="5.2" width="2.2" height="5.4" rx="1.1" fill="url(#cx-antenna)" />
      <circle cx="24" cy="4" r="2.6" fill="#5b86ff" />

      {/* 两侧耳朵 */}
      <rect x="1.5" y="20" width="4.6" height="9" rx="2.3" fill="#a9c3f7" />
      <rect x="41.9" y="20" width="4.6" height="9" rx="2.3" fill="#a9c3f7" />

      {/* 头壳 */}
      <rect x="5.5" y="9.5" width="37" height="30" rx="11" fill="url(#cx-shell)" stroke="#c6d7f7" strokeWidth="1" />

      {/* 面罩 */}
      <rect x="10.5" y="16" width="27" height="17" rx="8.5" fill="#16244a" />

      {/* 眼睛：竖圆角胶囊，带一点高光 */}
      <rect x="17.2" y="20.6" width="3.6" height="7" rx="1.8" fill="#7db2ff" />
      <rect x="27.2" y="20.6" width="3.6" height="7" rx="1.8" fill="#7db2ff" />

      {/* 微笑 */}
      <path d="M20.8 29.2q3.2 2.6 6.4 0" stroke="#7db2ff" strokeWidth="1.7" strokeLinecap="round" fill="none" />
    </svg>
  );
}
