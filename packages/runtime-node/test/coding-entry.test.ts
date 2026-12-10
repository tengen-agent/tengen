import { describe, expect, it } from "vitest";
import * as coding from "../src/coding/index.js";
import * as root from "../src/index.js";

describe("runtime-node coding entry", () => {
	it("publishes the Node coding tool implementation surface", () => {
		expect(root.createCodingToolsFeature).toBe(coding.createCodingToolsFeature);
		expect(root.createReadTool).toBe(coding.createReadTool);
		expect(root.InMemoryCodingToolRegistry).toBe(coding.InMemoryCodingToolRegistry);
	});

	it("does not publish retired coding-agent singleton collections", () => {
		expect("codingTools" in root).toBe(false);
		expect("readOnlyTools" in root).toBe(false);
		expect("readTool" in root).toBe(false);
	});

	it("marks read/search/command tools parallel-capable and edit/write as serial barriers", () => {
		const env = coding.createNodeCodingToolEnvironment({
			cwd: process.cwd(),
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
			commandExecutor: { execute: async () => ({ content: [] }) },
			executableResolver: { resolve: async () => undefined },
		});
		try {
			const byName = new Map(env.registrations.map((entry) => [entry.tool.name, entry.tool]));
			for (const name of ["read", "grep", "glob", "find", "ls", "dir_tree", "bash", "shell"]) {
				if (byName.has(name)) {
					expect(byName.get(name)?.supportsParallelToolCalls, `tool ${name}`).toBe(true);
				}
			}
			expect(byName.get("edit")?.supportsParallelToolCalls).toBe(false);
			expect(byName.get("write")?.supportsParallelToolCalls).toBe(false);
		} finally {
			env.dispose();
		}
	});
});
