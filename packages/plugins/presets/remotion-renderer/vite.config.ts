import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tengenPluginFederation({
			name: "remotion_renderer",
			entry: "./src/index.ts",
			hostUi: true,
		}),
	],
});
