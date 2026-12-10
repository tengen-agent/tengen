import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import { describe, expect, it } from "vitest";
import { type CommandToolExecutor, createNodeCodingToolEnvironment } from "../../src/coding/index.js";

describe("Node coding tool environment", () => {
	it("creates the Node registration set without owning scenario policy", () => {
		const environment = createNodeCodingToolEnvironment({
			cwd: "C:/workspace",
			commandExecutor: successfulCommandExecutor,
			executableResolver: { resolve: async () => undefined },
			editPathPolicy: allowAllPaths,
			writePathPolicy: allowAllPaths,
		});

		expect(environment.registrations.map(({ tool }) => tool.name)).toEqual([
			"read",
			"edit",
			process.platform === "win32" ? "shell" : "bash",
			"ls",
			"glob",
			"grep",
			"find",
			"dir_tree",
			"write",
		]);
		expect(environment.backgroundService).toBeUndefined();
		expect(() => environment.dispose()).not.toThrow();
	});

	it.each([
		["win32", "shell"],
		["linux", "bash"],
	] as const)("selects the supported command implementation for %s", (platform, commandToolName) => {
		const environment = createNodeCodingToolEnvironment({
			cwd: "C:/workspace",
			platform,
			commandExecutor: successfulCommandExecutor,
			executableResolver: { resolve: async () => undefined },
			editPathPolicy: allowAllPaths,
			writePathPolicy: allowAllPaths,
		});

		expect(
			environment.registrations.map(({ tool }) => tool.name).filter((name) => name === "bash" || name === "shell"),
		).toEqual([commandToolName]);
		environment.dispose();
	});

	it("requires an explicit command execution port", () => {
		expect(() =>
			createNodeCodingToolEnvironment({
				cwd: "C:/workspace",
				executableResolver: { resolve: async () => undefined },
				editPathPolicy: allowAllPaths,
				writePathPolicy: allowAllPaths,
			}),
		).toThrowError("requires foregroundCommand or commandExecutor");
	});

	it("wires executableResolver into glob, grep, find, and dir_tree", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "tengen-node-tool-env-"));
		const resolvedTools: string[] = [];
		try {
			const environment = createNodeCodingToolEnvironment({
				cwd: workspace,
				commandExecutor: successfulCommandExecutor,
				executableResolver: {
					resolve: async (tool) => {
						resolvedTools.push(tool);
						return undefined;
					},
				},
				editPathPolicy: allowAllPaths,
				writePathPolicy: allowAllPaths,
			});
			const byName = new Map(environment.registrations.map(({ tool }) => [tool.name, tool]));
			const signal = new AbortController().signal;
			const request = { sessionId: "session-1", turnId: "turn-1", signal };

			await expect(
				byName.get("glob")!.execute({ ...request, toolCallId: "1", input: { pattern: "*.ts" } }),
			).rejects.toThrow("ripgrep (rg) is not available");
			await expect(
				byName.get("grep")!.execute({ ...request, toolCallId: "2", input: { pattern: "foo" } }),
			).rejects.toThrow("ripgrep (rg) is not available");
			await expect(
				byName.get("find")!.execute({ ...request, toolCallId: "3", input: { pattern: "*.ts" } }),
			).rejects.toThrow("fd is not available");
			await expect(byName.get("dir_tree")!.execute({ ...request, toolCallId: "4", input: {} })).rejects.toThrow(
				"fd is not available",
			);

			expect(resolvedTools).toEqual(["rg", "rg", "fd", "fd"]);
			environment.dispose();
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

const successfulCommandExecutor: CommandToolExecutor = {
	execute: async (): Promise<RuntimeToolResult> => ({ content: [{ type: "text", text: "ok" }] }),
};

const allowAllPaths = { getRejectionReason: () => undefined };
