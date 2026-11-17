import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { PreviewWindow } from "./PreviewWindow";
import { RuleOriginWindow } from "./RuleOriginWindow";
import { SettingsWindow } from "./SettingsWindow";
import { LoginGate } from "./LoginGate";
import { initFontSize } from "./font-size";
import { initAutoHideScrollbar } from "./scrollbar-auto-hide";
import { initTheme } from "./theme";
import "./styles.css";

/**
 * 主题必须在**任何渲染之前**应用。
 *
 * 放在 `createRoot` 之前而不是放进 React 的 effect 里：effect 在首帧之后
 * 才跑，暗色用户会先看到一帧白底（闪白）。这件事在 60Hz 屏幕上就是
 * 一次清晰的闪烁，观感上比"没有暗色模式"更糟。
 *
 * 同理也放在 `initFontSize` 之前 —— 字号只影响排版，主题影响整屏底色，
 * 先定底色再定字号，避免中间态。
 */
initTheme();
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
const search = new URLSearchParams(window.location.search);
const previewFile = search.get("previewFile");
const ruleOrigin = search.get("ruleOrigin");
const settingsWindow = search.get("settings") === "1";

/**
 * 设置窗、预览窗、规则来源窗都不挂 App。
 * App 一挂载就会 pi:start，设置窗再挂一次会和主窗口抢当前会话。
 */
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {previewFile ? (
      <PreviewWindow path={previewFile} />
    ) : ruleOrigin ? (
      <RuleOriginWindow />
    ) : settingsWindow ? (
      <SettingsWindow />
    ) : (
      <LoginGate>
        <App />
      </LoginGate>
    )}
  </React.StrictMode>
);