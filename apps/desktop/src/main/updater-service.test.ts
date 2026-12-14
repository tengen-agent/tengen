import type { ProgressInfo } from "builder-util-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateEngine, UpdateEngineCheckResult, UpdateEngineDownload } from "./updater-engine.js";
import { resolveUpdateMode, UpdaterService } from "./updater-service.js";

class FakeUpdateEngine implements UpdateEngine {
	checkResult: UpdateEngineCheckResult | null = null;
	installCalls = 0;
	cancelCalls = 0;
	private progressHandler: ((progress: ProgressInfo) => void) | null = null;
	private stagingHandler: (() => void) | null = null;
	private resolveDownload: ((paths: string[]) => void) | null = null;

	async checkForUpdates(): Promise<UpdateEngineCheckResult | null> {
		return this.checkResult;
	}

	downloadUpdate(onProgress: (progress: ProgressInfo) => void, onStaging?: () => void): UpdateEngineDownload {
		this.progressHandler = onProgress;
		this.stagingHandler = onStaging ?? null;
		return {
			promise: new Promise<string[]>((resolve) => {
				this.resolveDownload = resolve;
			}),
			cancel: () => {
				this.cancelCalls += 1;
			},
		};
	}

	emitProgress(progress: ProgressInfo): void {
		this.progressHandler?.(progress);
	}

	emitStaging(): void {
		this.stagingHandler?.();
	}

	completeDownload(paths: string[]): void {
		this.resolveDownload?.(paths);
	}

	async quitAndInstall(): Promise<void> {
		this.installCalls += 1;
	}
}

const translate = (key: string): string => key;

function createUpToDateEngine(): FakeUpdateEngine {
	const engine = new FakeUpdateEngine();
	engine.checkResult = { hasUpdate: false, info: { version: "0.5.21" } };
	return engine;
}

function createResumeEvents(): {
	events: { onResume(listener: () => void): () => void };
	emit: () => void;
	listenerCount: () => number;
} {
	const listeners = new Set<() => void>();
	return {
		emit: () => {
			for (const listener of listeners) listener();
		},
		events: {
			onResume: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
		listenerCount: () => listeners.size,
	};
}

function createAvailableEngine(): FakeUpdateEngine {
	const engine = new FakeUpdateEngine();
	engine.checkResult = {
		hasUpdate: true,
		info: {
			version: "0.6.0",
			releaseNote: "Release notes",
			assetFileName: "Tengen-0.6.0.exe",
			totalBytes: 1_000,
		},
	};
	return engine;
}

describe("UpdaterService", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it("maps an available electron-updater release to the existing state contract", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate);

		await service.check();

		expect(service.getState()).toMatchObject({
			phase: "available",
			currentVersion: "0.5.21",
			latestVersion: "0.6.0",
			releaseNote: "Release notes",
			assetFileName: "Tengen-0.6.0.exe",
			totalBytes: 1_000,
		});
	});

	// 连不上更新源（例如所在网络访问不了 GitHub）时必须报错，不能落回 idle：
	// 两处界面都把 idle 显示成「已是最新版本」，用户会以为没有新版本。
	it("reports a failed check as an error instead of up to date", async () => {
		const engine = new FakeUpdateEngine();
		engine.checkForUpdates = async () => {
			throw new Error("net::ERR_CONNECTION_TIMED_OUT");
		};
		const service = new UpdaterService(engine, "0.6.31", "in-app", translate);

		await service.check();

		expect(service.getState()).toMatchObject({ phase: "error", error: "updater.errors.networkError" });
	});

	it.each([
		["Chromium net timeout", new Error("net::ERR_CONNECTION_TIMED_OUT"), "updater.errors.networkError"],
		["Chromium proxy failure", new Error("net::ERR_PROXY_CONNECTION_FAILED"), "updater.errors.networkError"],
		[
			"Node DNS lookup failure",
			Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), { code: "ENOTFOUND" }),
			"updater.errors.networkError",
		],
		[
			"TLS certificate error",
			Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
			"updater.errors.networkError",
		],
		[
			"network error wrapped in cause",
			new Error("request failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }),
			"updater.errors.networkError",
		],
		[
			"network timeout wrapped by GitHubProvider feed error",
			Object.assign(
				new Error(
					"Cannot parse releases feed: Error: Unable to find latest version on GitHub: Error: net::ERR_CONNECTION_TIMED_OUT",
				),
				{ code: "ERR_UPDATER_INVALID_RELEASE_FEED" },
			),
			"updater.errors.networkError",
		],
		[
			"internal null httpExecutor TypeError (v0.1.2 regression)",
			new TypeError("Cannot read properties of null (reading 'request')"),
			"updater.errors.checkFailed",
		],
		[
			"local update config read failure",
			Object.assign(new Error("EACCES: permission denied, open 'app-update.yml'"), { code: "EACCES" }),
			"updater.errors.checkFailed",
		],
		[
			"missing latest.yml (ERR_UPDATER_CHANNEL_FILE_NOT_FOUND)",
			Object.assign(new Error("Cannot find latest.yml in the latest release artifacts: HttpError: 404"), {
				code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
			}),
			"updater.errors.metadataUnavailable",
		],
		[
			"HTTP 404 for latest.yml without custom code",
			Object.assign(
				new Error("HttpError: 404 https://github.com/example/repo/releases/download/v1.0.0/latest.yml"),
				{
					statusCode: 404,
				},
			),
			"updater.errors.metadataUnavailable",
		],
		[
			"GitHub rate limiting (429)",
			Object.assign(new Error("HttpError: 429 Too Many Requests"), { statusCode: 429 }),
			"updater.errors.rateLimited",
		],
		[
			"upstream server error (502)",
			Object.assign(new Error("HttpError: 502 Bad Gateway"), { statusCode: 502 }),
			"updater.errors.serverError",
		],
		[
			"invalid release feed",
			Object.assign(new Error("Cannot parse releases feed"), { code: "ERR_UPDATER_INVALID_RELEASE_FEED" }),
			"updater.errors.serverError",
		],
	])("classifies %s accurately", async (_label, failure, expectedErrorKey) => {
		const engine = new FakeUpdateEngine();
		engine.checkForUpdates = async () => {
			throw failure;
		};
		const service = new UpdaterService(engine, "0.6.47", "in-app", translate);

		await service.check();

		expect(service.getState()).toMatchObject({ phase: "error", error: expectedErrorKey });
	});

	it("reports a missing update configuration as an error instead of up to date", async () => {
		const service = new UpdaterService(new FakeUpdateEngine(), "0.6.31", "in-app", translate);

		await service.check();

		expect(service.getState()).toMatchObject({
			phase: "error",
			error: "updater.errors.configurationUnavailable",
		});
	});

	it("reports progress and marks the downloaded update ready", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate);
		await service.check();

		const downloadPromise = service.startDownload();
		engine.emitProgress({
			bytesPerSecond: 100,
			delta: 500,
			percent: 50,
			total: 1_000,
			transferred: 500,
		});
		expect(service.getState()).toMatchObject({
			phase: "downloading",
			progress: 0.5,
			downloadedBytes: 500,
		});

		engine.completeDownload(["C:\\updates\\Tengen-0.6.0.exe"]);
		await downloadPromise;

		expect(service.getState()).toMatchObject({
			phase: "ready",
			progress: 1,
		});
		await service.install();
		expect(engine.installCalls).toBe(1);
	});

	it("cancels an active download without surfacing a download error", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate);
		await service.check();
		void service.startDownload();

		service.cancel();

		expect(engine.cancelCalls).toBe(1);
		expect(service.getState()).toMatchObject({
			phase: "idle",
			error: undefined,
		});
	});

	it("cancels a stalled download and allows the user to retry", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			downloadStallTimeoutMs: 1_000,
		});
		await service.check();
		void service.startDownload();

		await vi.advanceTimersByTimeAsync(900);
		engine.emitProgress({
			bytesPerSecond: 100,
			delta: 100,
			percent: 10,
			total: 1_000,
			transferred: 100,
		});
		await vi.advanceTimersByTimeAsync(900);
		expect(engine.cancelCalls).toBe(0);

		await vi.advanceTimersByTimeAsync(100);
		expect(engine.cancelCalls).toBe(1);
		expect(service.getState()).toMatchObject({
			phase: "error",
			progress: undefined,
			error: "updater.errors.downloadFailed",
		});
	});

	it("does not treat Squirrel.Mac staging as a stalled download", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			downloadStallTimeoutMs: 1_000,
			stagingTimeoutMs: 10_000,
		});
		await service.check();
		const downloadPromise = service.startDownload();

		// 引擎把网络阶段压缩到 0～90%，暂存期间进度停在这里不再变化。
		engine.emitProgress({
			bytesPerSecond: 100,
			delta: 1_000,
			percent: 90,
			total: 1_000,
			transferred: 1_000,
		});
		engine.emitStaging();
		expect(service.getState()).toMatchObject({
			phase: "downloading",
			progress: 0.9,
			downloadedBytes: 1_000,
		});

		// 暂存期间没有任何进度事件，短停滞超时不得触发。
		await vi.advanceTimersByTimeAsync(5_000);
		expect(engine.cancelCalls).toBe(0);
		expect(service.getState().phase).toBe("downloading");

		engine.completeDownload(["/Applications/Tengen.app"]);
		await downloadPromise;
		expect(service.getState().phase).toBe("ready");
	});

	it("gives up when Squirrel.Mac never finishes staging", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			downloadStallTimeoutMs: 1_000,
			stagingTimeoutMs: 10_000,
		});
		await service.check();
		void service.startDownload();

		engine.emitStaging();
		await vi.advanceTimersByTimeAsync(10_000);

		expect(engine.cancelCalls).toBe(1);
		expect(service.getState()).toMatchObject({
			phase: "error",
			error: "updater.errors.downloadFailed",
		});
	});

	it("keeps a downloaded update ready when cancel is requested", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate);
		await service.check();
		const downloadPromise = service.startDownload();
		engine.completeDownload(["C:\\updates\\Tengen-0.6.0.exe"]);
		await downloadPromise;

		service.cancel();

		expect(engine.cancelCalls).toBe(0);
		expect(service.getState().phase).toBe("ready");
	});

	it("keeps checking on a schedule while the app stays open", async () => {
		const engine = createUpToDateEngine();
		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, { periodicCheckIntervalMs: 60_000 });

		await service.onAppReady();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkSpy).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(checkSpy).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(checkSpy).toHaveBeenCalledTimes(3);

		service.dispose();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(checkSpy).toHaveBeenCalledTimes(3);
	});

	it("does not re-check while an update is already available or downloading", async () => {
		const engine = createAvailableEngine();
		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			autoDownloadDelayMs: 10_000_000,
			periodicCheckIntervalMs: 60_000,
		});

		await service.onAppReady();
		await vi.advanceTimersByTimeAsync(0);
		expect(service.getState().phase).toBe("available");

		await vi.advanceTimersByTimeAsync(180_000);
		expect(checkSpy).toHaveBeenCalledTimes(1);

		service.dispose();
	});

	it("checks again after the machine wakes from sleep", async () => {
		const engine = createUpToDateEngine();
		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		const resume = createResumeEvents();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			periodicCheckIntervalMs: 600_000,
			backgroundCheckMinGapMs: 60_000,
			systemEvents: resume.events,
		});

		await service.onAppReady();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkSpy).toHaveBeenCalledTimes(1);

		// 距离上一次检查太近的唤醒（合盖再开、切换电源）不应重复请求更新源。
		await vi.advanceTimersByTimeAsync(30_000);
		resume.emit();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkSpy).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60_000);
		resume.emit();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkSpy).toHaveBeenCalledTimes(2);

		// 唤醒补查后周期重新对齐，补查之后的一个完整间隔才再查一次。
		await vi.advanceTimersByTimeAsync(599_000);
		expect(checkSpy).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(checkSpy).toHaveBeenCalledTimes(3);

		service.dispose();
		expect(resume.listenerCount()).toBe(0);
	});

	it("syncs opportunistically when the user opens the settings menu", async () => {
		const engine = createUpToDateEngine();
		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			backgroundCheckMinGapMs: 60_000,
			periodicCheckIntervalMs: 600_000,
		});

		await service.onAppReady();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkSpy).toHaveBeenCalledTimes(1);

		// 反复开合菜单不应反复请求更新源。
		await service.syncInBackground();
		await service.syncInBackground();
		expect(checkSpy).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60_000);
		await service.syncInBackground();
		expect(checkSpy).toHaveBeenCalledTimes(2);

		service.dispose();
	});

	it("does not sync in the background while a download is in flight", async () => {
		const engine = createAvailableEngine();
		const service = new UpdaterService(engine, "0.5.21", "in-app", translate, {
			backgroundCheckMinGapMs: 0,
			periodicCheckIntervalMs: 0,
		});
		await service.check();
		void service.startDownload();
		expect(service.getState().phase).toBe("downloading");

		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		await service.syncInBackground();

		expect(checkSpy).not.toHaveBeenCalled();
		expect(service.getState().phase).toBe("downloading");
		service.cancel();
		service.dispose();
	});

	it("keeps manual updates off the feed at startup, on resume, on a timer, and on request", async () => {
		const engine = createAvailableEngine();
		const check = vi.spyOn(engine, "checkForUpdates");
		const resume = createResumeEvents();
		const releasePageUrl = "https://github.com/example/my-tengen/releases";
		const service = new UpdaterService(engine, "0.5.21", "manual", translate, {
			backgroundCheckMinGapMs: 0,
			periodicCheckIntervalMs: 100,
			releasePageUrl,
			systemEvents: resume.events,
		});

		await service.onAppReady();
		resume.emit();
		await vi.advanceTimersByTimeAsync(500);
		await service.syncInBackground();
		const state = await service.check();

		expect(state).toEqual({ phase: "idle", currentVersion: "0.5.21", manualUpdate: true, releasePageUrl });
		expect(await service.startDownload()).toEqual(state);
		expect(check.mock.calls).toEqual([]);
		expect(resume.listenerCount()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		service.dispose();
	});

	it.each([
		["development", { phase: "error", error: "updater.errors.developmentUnsupported" }],
		["external", { phase: "idle", externallyManaged: true }],
	] as const)("keeps %s installs off the update feed", async (mode, expected) => {
		const engine = new FakeUpdateEngine();
		const checkSpy = vi.spyOn(engine, "checkForUpdates");
		const service = new UpdaterService(engine, "1.0.0", mode, translate);

		await service.onAppReady();
		await service.syncInBackground();
		const checked = await service.check();

		expect(checked).toMatchObject({ currentVersion: "1.0.0", ...expected });
		expect(await service.startDownload()).toEqual(checked);
		expect(checkSpy).not.toHaveBeenCalled();
	});

	it.each([
		[{ isPackaged: false, updaterActive: false, hasUpdateSource: false }, "development"],
		[{ isPackaged: true, updaterActive: true, hasUpdateSource: true }, "in-app"],
		[{ isPackaged: true, updaterActive: false, hasUpdateSource: true }, "external"],
		[{ isPackaged: true, updaterActive: true, hasUpdateSource: false }, "external"],
	] as const)("resolves %o to the %s update mode", (input, expected) => {
		expect(resolveUpdateMode(input)).toBe(expected);
	});

	// tengen-agent/tengen#110：MSI/ZIP 没带 app-update.yml，启动、周期与手动检查全部 ENOENT，
	// 界面却显示「连不上更新服务器」。
	it("tells a package without an update source to update through its install channel instead of failing every check", async () => {
		const engine = new FakeUpdateEngine();
		// 假如还去检查，就会像线上一样得到 ENOENT，状态变成 error。
		vi.spyOn(engine, "checkForUpdates").mockRejectedValue(
			new Error("ENOENT: no such file or directory, open 'resources\\app-update.yml'"),
		);
		const mode = resolveUpdateMode({ isPackaged: true, updaterActive: true, hasUpdateSource: false });
		const service = new UpdaterService(engine, "0.6.41", mode, translate, { periodicCheckIntervalMs: 0 });

		await service.onAppReady();
		const checked = await service.check();

		expect(checked).toMatchObject({ phase: "idle", currentVersion: "0.6.41", externallyManaged: true });
		expect(checked.error).toBeUndefined();
		service.dispose();
	});
});
