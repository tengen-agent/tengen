import tailwindcss from "@tailwindcss/vite";
import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tailwindcss(),
		tengenPluginFederation({
			name: "comfyui_media_provider",
			entry: "./src/index.tsx",
		}),
	],
	oxc: { jsx: { runtime: "automatic", importSource: "react" } },
});
