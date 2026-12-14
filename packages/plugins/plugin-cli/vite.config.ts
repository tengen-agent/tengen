import { defineConfig } from "vite-plus";

export default defineConfig({
	pack: {
		entry: ["src/index.ts", "src/cli.ts"],
		format: "esm",
		// 保留已发布的 bin / exports 路径以及由 tsc 生成的声明。
		fixedExtension: false,
		clean: false,
		dts: false,
	},
});
