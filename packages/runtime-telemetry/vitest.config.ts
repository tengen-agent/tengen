import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({ resolve: { alias: {
	"@tengen/runtime-core/observation": fileURLToPath(new URL("../runtime-core/src/observation/index.ts", import.meta.url)),
	"@tengen/agent-core": fileURLToPath(new URL("../agent/src/index.ts", import.meta.url)),
} }, test: { environment: "node" } });
