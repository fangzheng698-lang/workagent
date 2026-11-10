import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { LoginGate } from "./LoginGate";
import { initFontSize } from "./font-size";
import { initAutoHideScrollbar } from "./scrollbar-auto-hide";
import "./styles.css";

initFontSize();
/* 滚动条滚一下才出现、停手 1 秒淡出（见 scrollbar-auto-hide.ts） */
initAutoHideScrollbar();

/**
 * 登录门包在 App 外层（ADR-0016 P2）。
 *
 * 为什么是外包而不是 App 内部的一个状态：未登录时 App 必须**完全不挂载** ——
 * 它一连上就会触发 `pi:start` 并读会话列表，而那时还没有"谁的"会话。
 * 外包让"未登录就碰不到会话链路"成为结构上的事实，而不是靠 if 记得挡住。
 */
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <LoginGate>
      <App />
    </LoginGate>
  </React.StrictMode>
);