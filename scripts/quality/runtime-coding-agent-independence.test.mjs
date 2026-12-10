import { describe, expect, it } from "vitest";
import { findRuntimeCodingAgentIndependenceViolations } from "./check-runtime-coding-agent-independence.mjs";

describe("Runtime Coding Agent independence guard", () => {
	it("accepts Runtime packages that depend only on lower-level contracts", () => {
		expect(
			findRuntimeCodingAgentIndependenceViolations({
				manifests: [
					{
						path: "packages/runtime-tools/package.json",
						content: { dependencies: { "@tengen/runtime-core": "workspace:*" } },
					},
				],
				files: [
					{
						path: "packages/runtime-tools/test/tool.test.ts",
						text: 'import { createRuntime } from "@tengen/runtime-core";',
					},
				],
			}),
		).toEqual([]);
	});

	it("rejects manifest, test, and configuration backedges", () => {
		expect(
			findRuntimeCodingAgentIndependenceViolations({
				manifests: [
					{
						path: "packages/runtime-tools/package.json",
						content: { devDependencies: { "@tengen/coding-agent": "workspace:*" } },
					},
				],
				files: [
					{
						path: "packages/runtime-tools/test/tool.test.ts",
						text: 'import { host } from "@tengen/coding-agent/host";',
					},
					{
						path: "packages/runtime-tools/vitest.config.ts",
						text: 'const alias = "@tengen/coding-agent/host";',
					},
				],
			}),
		).toEqual([
			"packages/runtime-tools/package.json: devDependencies must not declare @tengen/coding-agent",
			"packages/runtime-tools/test/tool.test.ts:1: Runtime package file depends on @tengen/coding-agent",
			"packages/runtime-tools/vitest.config.ts:1: Runtime package file depends on @tengen/coding-agent",
		]);
	});
});
