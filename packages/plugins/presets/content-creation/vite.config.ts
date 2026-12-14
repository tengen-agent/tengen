import tailwindcss from "@tailwindcss/vite";
import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tailwindcss(),
		tengenPluginFederation({
			name: "content_creation",
			entry: "./src/index.tsx",
			hostUi: true,
		}),
	],
	oxc: { jsx: { runtime: "automatic", importSource: "react" } },
});
