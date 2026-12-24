import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// One id per build, baked into both the page and the Worker. The page polls /api/frame and
// reloads when the Worker reports a different id, so frames pick up a deploy on their own.
const BUILD_ID = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);

export default defineConfig({
	define: { __BUILD_ID__: JSON.stringify(BUILD_ID) },
	build: { target: "chrome100" }, // the frames run Android WebView 106
	plugins: [cloudflare()],
});
