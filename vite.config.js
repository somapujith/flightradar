import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

const cesium = "node_modules/cesium/Build/Cesium";
const api = `http://localhost:${process.env.PORT || 8787}`;

export default defineConfig({
  define: { CESIUM_BASE_URL: JSON.stringify("/cesium") },
  plugins: [
    viteStaticCopy({
      targets: ["Workers", "ThirdParty", "Assets", "Widgets"].map(d => ({ src: `${cesium}/${d}`, dest: "cesium", rename: { stripBase: 4 } })),
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": api,
      "/ws": { target: api.replace("http", "ws"), ws: true },
    },
  },
  build: { chunkSizeWarningLimit: 8000, target: "es2022" },
});
