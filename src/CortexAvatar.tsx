/**
 * Cortex 头像 —— 应用图标本身（build/icon.png），不是另一张吉祥物。
 *
 * 界面里所有「Cortex 自己」的位置都走这个组件：欢迎页、左下角账号、
 * 收起态入口、头像菜单、会话列表底座卡、执行面板专家卡。换图只改这一处。
 *
 * 资源是从图标裁掉四周透明边后的 320×320 PNG。直接引用 build/icon.png
 * 会把 Vite 资源链绑到打包目录，而且 1024 原图四边各有约 10% 透明，
 * 缩到 13px 的会话列表里机器人会缩成一个点。
 */
import robotUrl from "./assets/cortex-robot.png";
import welcomeUrl from "./assets/cortex-welcome.png";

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
