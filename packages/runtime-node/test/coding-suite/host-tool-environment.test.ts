import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import { describe, expect, it } from "vitest";
import { type CommandToolExecutor, createNodeHostCodingToolEnvironment } from "../../src/coding/index.js";

describe("Node host coding tool environment", () => {
	it("assembles the Node platform Tool set with command tool matching the resolved shell", () => {
		const bashEnvironment = createNodeHostCodingToolEnvironment({
			cwd: "C:/workspace",
			toolsDirectory: "C:/tools",
			resolveShell: () => ({ executable: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] }),
			commandExecutor: successfulCommandExecutor,
			resolveExecutable: async () => undefined,
			editPathPolicy: allowAllPaths,
			writePathPolicy: allowAllPaths,
		});

		expect(bashEnvironment.registrations.map(({ tool }) => tool.name)).toEqual([
			"read",
			"edit",
			"bash",
			"ls",
			"glob",
			"grep",
			"find",
			"dir_tree",
			"write",
		]);
		bashEnvironment.dispose();

		const shellEnvironment = createNodeHostCodingToolEnvironment({
			cwd: "C:/workspace",
			toolsDirectory: "C:/tools",
			resolveShell: () => ({
				executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
				args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			}),
			commandExecutor: successfulCommandExecutor,
			resolveExecutable: async () => undefined,
			editPathPolicy: allowAllPaths,
			writePathPolicy: allowAllPaths,
		});

		expect(shellEnvironment.registrations.map(({ tool }) => tool.name)).toEqual([
			"read",
			"edit",
			"shell",
			"ls",
			"glob",
			"grep",
			"find",
			"dir_tree",
			"write",
		]);
		shellEnvironment.dispose();
	});
});

const successfulCommandExecutor: CommandToolExecutor = {
	execute: async (): Promise<RuntimeToolResult> => ({ content: [{ type: "text", text: "ok" }] }),
};

const allowAllPaths = { getRejectionReason: () => undefined };
