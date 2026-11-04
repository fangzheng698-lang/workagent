import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
    /*
     * src 里有成对的 .js / .tsx。默认 .js 优先，构建会吃到过期的 App.js，
     * 桌面端永远看不到 App.tsx 里新加的三点菜单。
     */
    extensions: [".tsx", ".ts", ".jsx", ".mjs", ".js", ".json"],
  },
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  build: { outDir: "dist", emptyOutDir: true }
});