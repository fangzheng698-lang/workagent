/**
 * Cortex 头像。
 *
 * icon = 应用图标本身（build/icon.png 裁边版），侧栏会话列表等小尺寸用。
 * welcome = 吉祥物猫（透明底动态 WebP：眨眼/弯眼笑/抖耳），欢迎页、品牌区、
 * 账号菜单这些「Cortex 性格」的位置用。换图只改这一处。
 *
 * icon 资源是从图标裁掉四周透明边后的 320×320 PNG。直接引用 build/icon.png
 * 会把 Vite 资源链绑到打包目录，而且 1024 原图四边各有约 10% 透明，
 * 缩到 13px 的会话列表里机器人会缩成一个点。
 */
import robotUrl from "./assets/cortex-robot.png";
import welcomeUrl from "./assets/cortex-cat-hero.webp";

export function CortexAvatar({
  size = 32,
  variant = "icon",
}: {
  size?: number;
  /** icon = 应用图标（侧栏等小尺寸）；welcome = 新建对话，只要机器人、不要方框。 */
  variant?: "icon" | "welcome";
}) {
  return (
    <img
      className="cortex-avatar"
      src={variant === "welcome" ? welcomeUrl : robotUrl}
      width={size}
      height={size}
      alt=""
      draggable={false}
    />
  );
}
