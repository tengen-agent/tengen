import { describe, expect, it } from "vitest";
import { createNodeHostSessionCommandEnvironment } from "../../src/coding/index.js";

describe("Node host Session command environment", () => {
	it("merges Session environment values, matches shell tool name, and owns an isolated background service", () => {
		const first = createNodeHostSessionCommandEnvironment({
			cwd: process.cwd(),
			resolveShell: () => ({ executable: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] }),
			environment: () => ({ BASE_ONLY: "base", OVERRIDE: "base" }),
			sessionEnvironment: { OVERRIDE: "session", SESSION_ONLY: "session" },
		});
		const second = createNodeHostSessionCommandEnvironment({
			cwd: process.cwd(),
			resolveShell: () => ({
				executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
				args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			}),
		});

		try {
			expect(first.commandEnvironment()).toMatchObject({
				BASE_ONLY: "base",
				OVERRIDE: "session",
				SESSION_ONLY: "session",
			});
			expect(first.registrations.map(({ tool }) => tool.name)).toEqual(["bash"]);
			expect(second.registrations.map(({ tool }) => tool.name)).toEqual(["shell"]);
			expect(first.backgroundService).not.toBe(second.backgroundService);
			expect(first.backgroundService.list()).toEqual([]);
			expect(second.backgroundService.list()).toEqual([]);
		} finally {
			first.dispose();
			second.dispose();
		}
	});
});
