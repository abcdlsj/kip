import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolveAccountBuildDefines } from "./scripts/account-build-config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: resolveAccountBuildDefines(),
  root: "src/webview",
  build: {
    outDir: "../../dist",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
