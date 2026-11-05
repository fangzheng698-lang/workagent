import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initFontSize } from "./font-size";
import { initAutoHideScrollbar } from "./scrollbar-auto-hide";
import "./styles.css";

initFontSize();
/* 滚动条滚一下才出现、停手 1 秒淡出（见 scrollbar-auto-hide.ts） */
initAutoHideScrollbar();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>
);