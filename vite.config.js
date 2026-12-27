import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import toastBridge from "./devtools/bridge/plugin.js";

const host = process.env.TAURI_DEV_HOST;

// Each platform gets its own dev port so desktop, iOS and Android can run side by side
const port = { ios: 1450, android: 1460 }[process.env.TAURI_ENV_PLATFORM] || 1420;

const mobile = ["android", "ios"].includes(process.env.TAURI_ENV_PLATFORM) || process.env.TOAST_FORCE_MOBILE === "1";

const mobileHtml = {
  name: "toast-mobile-html",
  transformIndexHtml(html) {
    return html
      .replace('<html lang="en">', '<html lang="en" class="t-mobile">')
      .replace(
        /<meta name="viewport"[^>]*>/,
        '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />\n    <meta name="theme-color" content="#4A3A3D" />',
      );
  },
};

// Stops :hover sticking after a tap on touch screens
const hoverOnlyWhereHoverable = {
  postcssPlugin: "toast-hover-media",
  Once(root, { AtRule }) {
    root.walkRules((rule) => {
      if (!rule.selector.includes(":hover")) return;
      if (rule.parent?.type === "atrule" && rule.parent.params === "(hover: hover)") return;
      const hover = rule.selectors.filter((s) => s.includes(":hover"));
      const rest = rule.selectors.filter((s) => !s.includes(":hover"));
      const media = new AtRule({ name: "media", params: "(hover: hover)" });
      media.append(rule.clone({ selectors: hover }));
      rule.after(media);
      if (rest.length) rule.selectors = rest;
      else rule.remove();
    });
  },
};

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), ...(mobile ? [mobileHtml] : []), toastBridge()],

  // Phone builds keep their own dep cache so a phone dev server never invalidates the desktop one
  cacheDir: mobile ? "node_modules/.vite-mobile" : "node_modules/.vite",

  define: {
    __TOAST_MOBILE__: JSON.stringify(mobile),
  },

  css: mobile ? { postcss: { plugins: [hoverOnlyWhereHoverable] } } : undefined,

  // Large libraries get their own chunks so no single file passes the size warning
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/node_modules\/(prosemirror-|orderedmap|rope-sequence|w3c-keyname)/.test(id)) return "prosemirror";
          if (/node_modules\/(@tiptap|linkifyjs)/.test(id)) return "tiptap";
          if (/node_modules\/(chart\.js|react-chartjs-2|@kurkle)/.test(id)) return "charts";
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: port + 1,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
