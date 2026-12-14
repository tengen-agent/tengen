import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
	test: { maxWorkers: 1, isolate: false },
	resolve: {
		alias: {
			"@noble": resolve(import.meta.dirname, "node_modules/@noble"),
			"@tengen/remote-control": resolve(import.meta.dirname, "../../packages/remote-control/src/index.ts"),
			"@tengen/remote-desktop/protocol": resolve(import.meta.dirname, "../../packages/remote-desktop/src/protocol-entry.ts"),
			"@tengen/remote-desktop": resolve(import.meta.dirname, "../../packages/remote-desktop/src/index.ts"),
		},
	},
});
