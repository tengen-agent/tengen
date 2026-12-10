import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	cleanupLoopbackTempDirs,
	createLoopbackTempDir,
	resolveSshHelperBuildOutcome,
	resolveWindowsLoopbackShellPath,
} from "./testing.js";

describe("loopback SSH testing helpers", () => {
	it("tracks created temp directories and removes them on cleanup", () => {
		const dir = createLoopbackTempDir("tengen-loopback-cleanup-test-");
		writeFileSync(join(dir, "sample.txt"), "ok");
		expect(existsSync(dir)).toBe(true);

		cleanupLoopbackTempDirs();
		expect(existsSync(dir)).toBe(false);
	});

	it("distinguishes missing local Go from CI failures and real go build errors", () => {
		expect(resolveSshHelperBuildOutcome({ status: 0 }, "/tmp/helper")).toBe("/tmp/helper");

		const enoent = Object.assign(new Error("spawnSync go ENOENT"), { code: "ENOENT" });
		expect(
			resolveSshHelperBuildOutcome({ status: null, error: enoent }, "/tmp/helper", {
				isCi: false,
				platform: "win32",
			}),
		).toBeUndefined();

		expect(() =>
			resolveSshHelperBuildOutcome({ status: null, error: enoent }, "/tmp/helper", {
				isCi: true,
				platform: "linux",
			}),
		).toThrow(/Go toolchain/);

		expect(() =>
			resolveSshHelperBuildOutcome({ status: 1, stderr: "syntax error in main.go" }, "/tmp/helper", {
				isCi: false,
				platform: "linux",
			}),
		).toThrow(/syntax error in main\.go/);
	});

	it("finds Git Bash sh.exe across standard Git and Scoop layouts on Windows", () => {
		const scoopShell = join("C:\\scoop", "apps", "git", "current", "bin", "sh.exe");
		const resolvedFromScoop = resolveWindowsLoopbackShellPath({
			gitPaths: ["C:\\scoop\\shims\\git.exe"],
			env: { SCOOP: "C:\\scoop" },
			fileExists: (candidate) => candidate.toLowerCase() === scoopShell.toLowerCase(),
		});
		expect(resolvedFromScoop?.toLowerCase()).toBe(scoopShell.toLowerCase());

		const programFilesShell = join("C:\\Program Files", "Git", "usr", "bin", "sh.exe");
		const resolvedFromProgramFiles = resolveWindowsLoopbackShellPath({
			gitPaths: [],
			env: { ProgramFiles: "C:\\Program Files" },
			fileExists: (candidate) => candidate.toLowerCase() === programFilesShell.toLowerCase(),
		});
		expect(resolvedFromProgramFiles?.toLowerCase()).toBe(programFilesShell.toLowerCase());
	});
});
