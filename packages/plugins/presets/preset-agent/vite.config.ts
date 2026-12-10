import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tengenPluginFederation({
			name: "preset_agent",
			entry: "./src/index.tsx",
		}),
	],
	esbuild: {
		jsx: "automatic",
		jsxImportSource: "react",
	},
});
