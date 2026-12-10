import tailwindcss from "@tailwindcss/vite";
import { tengenPluginFederation } from "@tengen-agent/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		tailwindcss(),
		tengenPluginFederation({
			name: "prompt_optimizer",
			entry: "./src/index.tsx",
			hostUi: true,
			// 设置页与舞台浮层复用宿主的 SettingSection / SegmentedControl / StageDialogContent。
			hostThemeUi: true,
		}),
	],
	esbuild: {
		jsx: "automatic",
		jsxImportSource: "react",
	},
});
