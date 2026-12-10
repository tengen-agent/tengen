import { describe, expect, it, vi } from "vitest";

vi.mock("./logger.js", () => ({
	getAppLogger: () => ({ info: () => undefined, warn: () => undefined }),
}));

import { fixWindowsScoopMisePath, parseScoopShimTarget } from "./fix-path.js";

describe("Windows Scoop mise PATH fix", () => {
	it("parses quoted and unquoted path entries from Scoop .shim files", () => {
		expect(parseScoopShimTarget('path = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe"\n')).toBe(
			"C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe",
		);
		expect(parseScoopShimTarget("path = C:\\scoop\\apps\\mise\\current\\bin\\mise.exe\nargs = --foo")).toBe(
			"C:\\scoop\\apps\\mise\\current\\bin\\mise.exe",
		);
		expect(parseScoopShimTarget("args = --version")).toBeUndefined();
	});

	it("inserts the real mise bin directory immediately before scoop\\shims and is idempotent", () => {
		const shimDir = "C:\\Users\\xiao\\scoop\\shims";
		const shimFile = `${shimDir}\\mise.shim`;
		const miseExe = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe";
		const miseBinDir = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin";
		const env: NodeJS.ProcessEnv = {
			Path: `C:\\Windows\\System32;${shimDir};C:\\Users\\xiao\\AppData\\Local\\mise\\shims`,
		};
		const options = {
			env,
			fileExists: (path: string) => path === shimFile || path === miseExe,
			readTextFile: () => `path = "${miseExe}"\n`,
		};

		expect(fixWindowsScoopMisePath(options)).toBe(miseBinDir);
		expect(env.Path).toBe(
			`C:\\Windows\\System32;${miseBinDir};${shimDir};C:\\Users\\xiao\\AppData\\Local\\mise\\shims`,
		);
		// 二次调用时目标目录已在 scoop\shims 之前，必须保持幂等不重复插入。
		expect(fixWindowsScoopMisePath(options)).toBeUndefined();
		expect(env.Path).toBe(
			`C:\\Windows\\System32;${miseBinDir};${shimDir};C:\\Users\\xiao\\AppData\\Local\\mise\\shims`,
		);
	});

	it("moves an existing mise bin entry ahead of scoop\\shims without duplicating it", () => {
		const shimDir = "C:\\Users\\xiao\\scoop\\shims";
		const shimFile = `${shimDir}\\mise.shim`;
		const miseExe = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe";
		const miseBinDir = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin";
		const env: NodeJS.ProcessEnv = {
			PATH: `C:\\Windows\\System32;${shimDir};${miseBinDir}`,
		};

		expect(
			fixWindowsScoopMisePath({
				env,
				fileExists: (path) => path === shimFile || path === miseExe,
				readTextFile: () => `path = "${miseExe}"`,
			}),
		).toBe(miseBinDir);
		expect(env.PATH).toBe(`C:\\Windows\\System32;${miseBinDir};${shimDir}`);
	});

	it("leaves PATH untouched when mise.shim or its target executable is missing", () => {
		const shimDir = "C:\\Users\\xiao\\scoop\\shims";
		const initialPath = `C:\\Windows\\System32;${shimDir}`;
		const env: NodeJS.ProcessEnv = { PATH: initialPath };

		expect(
			fixWindowsScoopMisePath({
				env,
				fileExists: (path) => path === `${shimDir}\\mise.shim`,
				readTextFile: () => 'path = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe"',
			}),
		).toBeUndefined();
		expect(env.PATH).toBe(initialPath);
	});
});
