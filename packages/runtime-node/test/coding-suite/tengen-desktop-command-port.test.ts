import nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodeCommandProcessAbortedError } from "../../src/coding/host/command-process.js";
import { createNodeTengenDesktopCommandPort } from "../../src/coding/host/tengen-desktop-command-port.js";
import { type CommandProcessPort, DesktopCommandAbortedError } from "../../src/coding/shared/desktop-command.js";

describe("Node Tengen Desktop command port", () => {
	it("prefers the explicit environment executable without reading configuration", async () => {
		const readTextFile = vi.fn<() => Promise<string>>();
		const port = createNodeTengenDesktopCommandPort({
			environment: { TENGEN_DESKTOP_EXE: "C:\\tools\\Tengen.exe" },
			fileExists: async (filePath) => filePath === "C:\\tools\\Tengen.exe",
			readTextFile,
		});

		await expect(port.locate()).resolves.toEqual({ path: "C:\\tools\\Tengen.exe" });
		expect(readTextFile).not.toHaveBeenCalled();
	});

	it("uses a valid configured executable before platform defaults", async () => {
		const requestedFiles: string[] = [];
		const port = createNodeTengenDesktopCommandPort({
			platform: "linux",
			environment: {},
			tengenHomePath: "/home/test/.tengen",
			fileExists: async (filePath) => filePath === "/opt/tengen/Tengen",
			readTextFile: async (filePath) => {
				requestedFiles.push(filePath);
				return JSON.stringify({ tengenAppPath: "/opt/tengen/Tengen", ignored: true });
			},
		});

		await expect(port.locate()).resolves.toEqual({ path: "/opt/tengen/Tengen" });
		expect(requestedFiles).toEqual([nodePath.join("/home/test/.tengen", "desktop-config.json")]);
	});

	it("reports a stale configured path when a default executable is available", async () => {
		const port = createNodeTengenDesktopCommandPort({
			platform: "darwin",
			environment: {},
			tengenHomePath: "/home/test/.tengen",
			fileExists: async (filePath) => filePath === "/Applications/Tengen.app/Contents/MacOS/Tengen",
			readTextFile: async () => JSON.stringify({ tengenAppPath: "/old/Tengen" }),
		});

		await expect(port.locate()).resolves.toEqual({
			path: "/Applications/Tengen.app/Contents/MacOS/Tengen",
			staleConfiguredPath: "/old/Tengen",
		});
	});

	it("includes a stale configured path when no executable can be found", async () => {
		const port = createNodeTengenDesktopCommandPort({
			platform: "linux",
			environment: {},
			tengenHomePath: "/home/test/.tengen",
			fileExists: async () => false,
			readTextFile: async () => JSON.stringify({ tengenAppPath: "/old/Tengen" }),
		});

		await expect(port.locate()).rejects.toThrow("Configured tengenAppPath is stale: /old/Tengen");
	});

	it("maps Node process cancellation to the platform-neutral command error", async () => {
		const commandProcess: CommandProcessPort = {
			async run() {
				throw new NodeCommandProcessAbortedError();
			},
		};
		const port = createNodeTengenDesktopCommandPort({ commandProcess });

		await expect(port.run("Tengen", [], { timeoutMs: 1 })).rejects.toBeInstanceOf(DesktopCommandAbortedError);
	});
});
