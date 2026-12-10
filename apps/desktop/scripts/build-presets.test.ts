import { afterEach, describe, expect, it, vi } from "vitest";
import {
	resolvePresetBuildConcurrency,
	runPresetBuilds,
	shouldSkipWorkspaceInstall,
} from "./build-presets.mjs";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("Desktop preset build orchestration", () => {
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
