import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tengenPluginFederation({
			name: "tengen_actions",
			entry: "./src/index.ts",
		}),
	],
});
