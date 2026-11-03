/**
 * 会话三点菜单落点。
 *
 * 用户看到的两个问题：
 *   1. 菜单从三点按钮往右铺，盖住右侧对话面板，面板点不到。
 *   2. 靠下的会话菜单继续往下排，出了窗口底边，下面的项点不到。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { placeConversationMenu } from "../src/menu-place.ts";

const menu = { width: 220, height: 430 };
const viewport = { width: 1280, height: 800 };

test("顶部会话：菜单右缘对齐按钮，不进入主区", () => {
  const anchor = { right: 228, top: 180, bottom: 210 };
  const pos = placeConversationMenu(anchor, menu, viewport);
  assert.equal(pos.x, anchor.right - menu.width);
  assert.ok(pos.x >= 8);
  assert.equal(pos.y, anchor.bottom + 6);
  assert.ok(pos.y + menu.height <= viewport.height - 8);
});

test("靠下会话：菜单向上翻，底边留在窗口内", () => {
  const anchor = { right: 228, top: 640, bottom: 670 };
  const pos = placeConversationMenu(anchor, menu, viewport);
  assert.equal(pos.x, anchor.right - menu.width);
  assert.equal(pos.y, anchor.top - menu.height - 6);
  assert.ok(pos.y >= 8);
  assert.ok(pos.y + menu.height <= viewport.height - 8);
});

test("菜单右缘不超过侧栏，主区从侧栏右边开始仍可点", () => {
  const sidebarRight = 236;
  const anchor = { right: 228, top: 180, bottom: 210 };
  const pos = placeConversationMenu(anchor, menu, viewport);
  assert.ok(pos.x + menu.width <= sidebarRight);
  assert.ok(pos.x + menu.width < sidebarRight + 1);
});

test("窗口比菜单矮：贴顶，不出现负坐标", () => {
  const anchor = { right: 228, top: 40, bottom: 70 };
  const pos = placeConversationMenu(anchor, menu, { width: 900, height: 360 });
  assert.equal(pos.y, 8);
  assert.ok(pos.x >= 8);
});
