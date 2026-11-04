/**
 * 对话页阅读列宽。默认走 WorkBuddy computeDynamicChatContentWidth。
 *
 * --conv-max 是用户拖拽后的覆盖（P1-6）。有覆盖时不写动态值，
 * 避免和「拖到接近页宽就恢复撑满」抢。
 */

import { computeDynamicChatContentWidth } from "./font-size";

export const CHAT_COLUMN_VAR = "--cb-chat-max-content-width";
export const CONV_MAX_VAR = "--conv-max";

export function dynamicColumnPx(containerWidth: number): string {
  return `${Math.round(computeDynamicChatContentWidth(containerWidth))}px`;
}

export function applyDynamicChatColumn(
  containerWidth: number,
  style: { setProperty(name: string, value: string): void; getPropertyValue(name: string): string },
): boolean {
  if (style.getPropertyValue(CONV_MAX_VAR).trim()) return false;
  style.setProperty(CHAT_COLUMN_VAR, dynamicColumnPx(containerWidth));
  return true;
}
