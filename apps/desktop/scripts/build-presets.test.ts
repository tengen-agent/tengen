import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	resolvePresetBuildConcurrency,
	runPresetBuilds,
	runPresetPnpm,
	shouldSkipWorkspaceInstall,
} from "./build-presets.mjs";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("Desktop preset build orchestration", () => {
	it("builds a preset with the inherited pnpm launcher when PATH has no native pnpm executable", async () => {
		const directory = mkdtempSync(join(tmpdir(), "preset pnpm "));
		try {
			const launcher = join(directory, "pnpm.cjs");
			writeFileSync(join(directory, "pnpm.cmd"), "@exit /b 70\r\n");
			writeFileSync(launcher, `require('node:fs').writeFileSync('built.json', JSON.stringify(process.argv.slice(2)));`);
			vi.stubEnv("npm_execpath", launcher);
			vi.stubEnv("PATH", directory);
			await runPresetPnpm(["run", "build"], directory, "构建插件");
			expect(JSON.parse(readFileSync(join(directory, "built.json"), "utf8"))).toEqual(["run", "build"]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("runs the parent pnpm entry even when PATH only provides a Windows shim", () => {
		const directory = mkdtempSync(join(tmpdir(), "desktop pnpm "));
		try {
			const launcher = join(directory, "pnpm.cjs");
			writeFileSync(join(directory, "pnpm.cmd"), "@exit /b 70\r\n");
			writeFileSync(launcher, "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 19;");
			const args = ["--target", "dir", "--output", "folder & other"];
			// Windows 的子进程环境不区分大小写，不能继承外层测试进程里可能同名的 pnpm 入口。
			const env = { SystemRoot: process.env.SystemRoot, TEMP: directory, TMP: directory, npm_execpath: launcher };
			const result = spawnSync(process.execPath, [join(import.meta.dirname, "run-open-source-build.mjs"), "--", ...args], {
				encoding: "utf8",
				env: { ...env, PATH: directory },
			});
			expect(result.status, result.stderr).toBe(19);
			expect(result.stdout).toContain(JSON.stringify(["run", "dist:desktop", ...args]));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("skips redundant workspace install in CI when workspace node_modules are already present", () => {
		expect(
			shouldSkipWorkspaceInstall({
				ci: "true",
				cacheInstallHash: "",
				installHash: "lock-hash",
				workspaceNodeModulesReady: true,
			}),
		).toBe(true);

		expect(
			shouldSkipWorkspaceInstall({
				ci: "true",
				cacheInstallHash: "",
				installHash: "lock-hash",
				workspaceNodeModulesReady: false,
			}),
		).toBe(false);
	});

	it("still requires a matching cache hash for local non-CI runs", () => {
		// 即使进程处于 CI=true，显式传入 ci: undefined 也必须按非 CI 处理，不能回退读取宿主 process.env.CI。
		vi.stubEnv("CI", "true");
		expect(
			shouldSkipWorkspaceInstall({
				ci: undefined,
				cacheInstallHash: "",
				installHash: "lock-hash",
				workspaceNodeModulesReady: true,
			}),
		).toBe(false);

		expect(
			shouldSkipWorkspaceInstall({
				ci: undefined,
				cacheInstallHash: "lock-hash",
				installHash: "lock-hash",
				workspaceNodeModulesReady: true,
			}),
		).toBe(true);
		// 省略 ci 键时仍按宿主 process.env.CI 判定。
		expect(
			shouldSkipWorkspaceInstall({
				cacheInstallHash: "",
				installHash: "lock-hash",
				workspaceNodeModulesReady: true,
			}),
		).toBe(true);
	});

	it("bounds preset build concurrency on Windows and non-Windows with env override", () => {
		// 显式传入 envConcurrency: undefined 时不得泄漏宿主 TENGEN_PRESET_BUILD_CONCURRENCY。
		vi.stubEnv("TENGEN_PRESET_BUILD_CONCURRENCY", "9");
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 4 })).toBe(9);
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 4, envConcurrency: "" })).toBe(2);
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 16, envConcurrency: undefined })).toBe(2);
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 1, envConcurrency: undefined })).toBe(1);
		expect(resolvePresetBuildConcurrency({ platform: "darwin", availableParallelism: 8, envConcurrency: undefined })).toBe(4);
		expect(resolvePresetBuildConcurrency({ platform: "linux", availableParallelism: 3, envConcurrency: undefined })).toBe(3);
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 4, envConcurrency: "6" })).toBe(6);
		expect(resolvePresetBuildConcurrency({ platform: "win32", availableParallelism: 4, envConcurrency: "0" })).toBe(2);
	});

	it("runs preset builds within the concurrency limit", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const completed: string[] = [];

		await runPresetBuilds(
			["browser", "git", "media-viewer", "office-viewer", "svg-viewer"],
			async (name) => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await Promise.resolve();
				completed.push(name);
				inFlight -= 1;
			},
			2,
		);

		expect(maxInFlight).toBe(2);
		expect(completed).toEqual(["browser", "git", "media-viewer", "office-viewer", "svg-viewer"]);
	});

	it("aborts in-flight siblings and stops scheduling remaining presets on first failure", async () => {
		const started: string[] = [];
		let siblingAborted = false;
		let siblingSettled = false;

		let releaseSibling!: () => void;
		const siblingReady = new Promise<void>((resolve) => {
			releaseSibling = resolve;
		});

		await expect(
			runPresetBuilds(
				["git", "media-viewer", "office-viewer"],
				async (name, signal) => {
					started.push(name);
					if (name === "git") {
						await siblingReady;
						throw new Error("构建 git失败");
					}
					await new Promise<void>((resolve) => {
						releaseSibling();
						signal.addEventListener(
							"abort",
							() => {
								siblingAborted = true;
								siblingSettled = true;
								resolve();
							},
							{ once: true },
						);
					});
				},
				2,
			),
		).rejects.toThrow("构建 git失败");

		expect(started).toEqual(["git", "media-viewer"]);
		expect(siblingAborted).toBe(true);
		expect(siblingSettled).toBe(true);
	});
});
