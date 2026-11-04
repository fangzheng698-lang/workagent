import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initFontSize } from "./font-size";
import "./styles.css";

initFontSize();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>
);