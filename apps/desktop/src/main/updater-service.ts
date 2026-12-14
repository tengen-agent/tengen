import { basename } from "node:path";
import type { BrowserWindow } from "electron";

import type { UpdaterState } from "../preload/api-types/updater.js";
import type { UpdaterMode } from "./updater-build-config.js";
import type { UpdateEngine, UpdateEngineDownload, UpdateEngineInfo } from "./updater-engine.js";

const EVENT_CHANNEL = "tengen:updater:state";
const DEFAULT_AUTO_DOWNLOAD_DELAY_MS = 20_000;
const DEFAULT_AUTO_DOWNLOAD_RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 120_000;
// 传输结束后的安装准备阶段没有任何进度事件（Squirrel.Mac 要解包近 1GB 的 bundle
// 再逐个校验签名），停滞超时会误判为下载失败，这里换用一个只防死锁的长兜底。
const DEFAULT_STAGING_TIMEOUT_MS = 600_000;
// 只在启动时检查一次，长期不退出应用的用户就长期收不到更新提示，
// 因此进程内还需要一条周期性重查，外加睡眠唤醒与用户打开设置菜单时的机会性补查。
const DEFAULT_PERIODIC_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1_000;
// 机会性补查的触发源都可能连发（合盖再开、反复开合菜单），与上一次检查间隔太近就跳过。
const DEFAULT_BACKGROUND_CHECK_MIN_GAP_MS = 30 * 60 * 1_000;

export type UpdaterTranslate = (key: string, options?: Record<string, unknown>) => string;

export type UpdateMode = UpdaterMode;

export interface UpdateModeInput {
	isPackaged: boolean;
	/** electron-updater 是否处于可用状态（即 `isUpdaterActive()`）。 */
	updaterActive: boolean;
	/** 是否有更新源：安装包里的 app-update.yml，或运行时显式设置的 feed。 */
	hasUpdateSource: boolean;
}

/**
 * 没有更新源的安装包（0.6.42 之前的 Windows MSI/ZIP 就是这样）每次检查都会因读不到
 * app-update.yml 而失败，按「通过原安装渠道更新」处理：不再反复检查，也不把它报成网络问题。
 */
export function resolveUpdateMode({ isPackaged, updaterActive, hasUpdateSource }: UpdateModeInput): UpdateMode {
	if (!isPackaged) return "development";
	return updaterActive && hasUpdateSource ? "in-app" : "external";
}

const NETWORK_ERROR_CODES = new Set([
	"ENOTFOUND",
	"ECONNREFUSED",
	"ECONNRESET",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENETDOWN",
	"EPIPE",
	"EPROTO",
	"ERR_SOCKET_TIMEOUT",
	"ERR_HTTP2_SESSION_ERROR",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
]);

const NETWORK_ERROR_MESSAGE_PATTERN =
	/\bnet::ERR_[A-Z0-9_]+\b|\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPROTO|ERR_TLS_[A-Z0-9_]+|CERT_[A-Z0-9_]+|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)\b|socket hang up|proxy connection failed|network error/i;

function isNetworkTransportError(error: unknown): boolean {
	const visited = new Set<unknown>();
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current != null && !visited.has(current); depth += 1) {
		visited.add(current);
		const record = typeof current === "object" ? (current as { code?: unknown; cause?: unknown }) : undefined;
		const code = typeof record?.code === "string" ? record.code.trim().toUpperCase() : undefined;
		if (code && NETWORK_ERROR_CODES.has(code)) return true;
		const message = current instanceof Error ? current.message : typeof current === "string" ? current : "";
		if (message && NETWORK_ERROR_MESSAGE_PATTERN.test(message)) return true;
		current = record?.cause;
	}
	return false;
}

/**
 * 按 electron-updater 错误码、HTTP 状态与底层传输错误分类检查更新失败原因：
 * 仅在明确命中网络/代理/TLS 传输错误时提示检查网络或代理，
 * 避免把客户端内部异常（如 TypeError）、缺少 latest*.yml（404）、限流（403/429）或 5xx 误报为网络不通。
 */
export function resolveUpdaterCheckErrorKey(error: unknown): string {
	const record = error && typeof error === "object" ? (error as { code?: unknown; statusCode?: unknown }) : undefined;
	const code = typeof record?.code === "string" ? record.code : undefined;
	const statusCode = typeof record?.statusCode === "number" ? record.statusCode : undefined;
	const message = error instanceof Error ? error.message : String(error ?? "");

	if (
		code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" ||
		((statusCode === 404 || /HttpError:\s*404\b/i.test(message)) && /latest[^/\s]*\.ya?ml/i.test(message))
	) {
		return "updater.errors.metadataUnavailable";
	}
	if (
		statusCode === 403 ||
		statusCode === 429 ||
		/HttpError:\s*(?:403|429)\b/i.test(message) ||
		/rate limit/i.test(message)
	) {
		return "updater.errors.rateLimited";
	}
	// GitHubProvider 在获取最新 tag 失败时会用 ERR_UPDATER_INVALID_RELEASE_FEED 包裹底层异常，
	// 先检查底层是否包含明确的网络/代理/TLS 错误，再归类为服务端异常。
	if (isNetworkTransportError(error)) {
		return "updater.errors.networkError";
	}
	if (
		code === "ERR_UPDATER_INVALID_RELEASE_FEED" ||
		code === "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" ||
		code === "ERR_UPDATER_INVALID_UPDATE_INFO" ||
		(statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
		/HttpError:\s*5\d\d\b/i.test(message)
	) {
		return "updater.errors.serverError";
	}
	return "updater.errors.checkFailed";
}

/**
 * 宿主提供的系统电源事件。订阅发生在 app ready 之后（Electron 的 `powerMonitor`
 * 在 ready 前不可用），因此这里只暴露订阅函数，由 {@link UpdaterService.onAppReady} 调用。
 */
export interface UpdaterSystemEvents {
	/** 订阅「系统从睡眠/休眠唤醒」，返回取消订阅函数。 */
	onResume(listener: () => void): () => void;
}

export interface UpdaterServiceOptions {
	autoDownloadDelayMs?: number;
	autoDownloadRetryDelaysMs?: readonly number[];
	downloadStallTimeoutMs?: number;
	stagingTimeoutMs?: number;
	/** 周期性重查间隔；<= 0 表示关闭周期性重查。 */
	periodicCheckIntervalMs?: number;
	/** 机会性补查（唤醒、打开设置菜单）与上一次检查之间要求的最小间隔。 */
	backgroundCheckMinGapMs?: number;
	releasePageUrl?: string;
	systemEvents?: UpdaterSystemEvents;
}

export class UpdaterService {
	private state: UpdaterState;
	private mainWindow: BrowserWindow | null = null;
	private latestInfo: UpdateEngineInfo | null = null;
	private activeDownload: UpdateEngineDownload | null = null;
	private autoDownloadTimer: NodeJS.Timeout | null = null;
	private downloadStallTimer: NodeJS.Timeout | null = null;
	private autoDownloadAttempts = 0;
	private autoDownloadOptOut = false;
	private lastProgressEmitAt = 0;
	private lastCheckStartedAt = 0;
	private checkPromise: Promise<UpdaterState> | null = null;
	private periodicCheckTimer: NodeJS.Timeout | null = null;
	private disposeSystemEvents: (() => void) | null = null;
	private readonly autoDownloadDelayMs: number;
	private readonly autoDownloadRetryDelaysMs: readonly number[];
	private readonly downloadStallTimeoutMs: number;
	private readonly stagingTimeoutMs: number;
	private readonly periodicCheckIntervalMs: number;
	private readonly backgroundCheckMinGapMs: number;
	private readonly systemEvents: UpdaterSystemEvents | undefined;

	constructor(
		private readonly engine: UpdateEngine,
		currentVersion: string,
		private readonly mode: UpdaterMode,
		private readonly translate: UpdaterTranslate,
		options: UpdaterServiceOptions = {},
	) {
		this.state = {
			phase: "idle",
			currentVersion,
			...(mode === "external" && { externallyManaged: true }),
			...(mode === "manual" && { manualUpdate: true }),
			...(options.releasePageUrl && { releasePageUrl: options.releasePageUrl }),
		};
		this.autoDownloadDelayMs = options.autoDownloadDelayMs ?? DEFAULT_AUTO_DOWNLOAD_DELAY_MS;
		this.autoDownloadRetryDelaysMs = options.autoDownloadRetryDelaysMs ?? DEFAULT_AUTO_DOWNLOAD_RETRY_DELAYS_MS;
		this.downloadStallTimeoutMs = options.downloadStallTimeoutMs ?? DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;
		this.stagingTimeoutMs = options.stagingTimeoutMs ?? DEFAULT_STAGING_TIMEOUT_MS;
		this.periodicCheckIntervalMs = options.periodicCheckIntervalMs ?? DEFAULT_PERIODIC_CHECK_INTERVAL_MS;
		this.backgroundCheckMinGapMs = options.backgroundCheckMinGapMs ?? DEFAULT_BACKGROUND_CHECK_MIN_GAP_MS;
		this.systemEvents = options.systemEvents;
	}

	setMainWindow(win: BrowserWindow): void {
		this.mainWindow = win;
		this.emit();
	}

	getState(): UpdaterState {
		return { ...this.state };
	}

	async onAppReady(): Promise<void> {
		if (this.mode !== "in-app") return;
		await this.engine.onAppReady?.();
		this.disposeSystemEvents =
			this.systemEvents?.onResume(() => {
				void this.syncInBackground();
			}) ?? null;
		void this.check();
		this.schedulePeriodicCheck();
	}

	/** 停止周期性重查并退订系统事件；进程退出或测试收尾时调用。 */
	dispose(): void {
		this.clearPeriodicCheckTimer();
		this.disposeSystemEvents?.();
		this.disposeSystemEvents = null;
	}

	check(): Promise<UpdaterState> {
		if (this.mode === "external" || this.mode === "manual") return Promise.resolve(this.getState());
		if (this.checkPromise) return this.checkPromise;
		this.lastCheckStartedAt = Date.now();
		this.checkPromise = this.runCheck().finally(() => {
			this.checkPromise = null;
		});
		return this.checkPromise;
	}

	private async runCheck(): Promise<UpdaterState> {
		if (this.mode === "development") {
			this.setState({
				phase: "error",
				error: this.translate("updater.errors.developmentUnsupported"),
			});
			return this.getState();
		}

		this.setState({ phase: "checking", error: undefined });
		try {
			const result = await this.engine.checkForUpdates();
			if (!result) {
				this.setState({
					phase: "error",
					error: this.translate("updater.errors.configurationUnavailable"),
				});
				return this.getState();
			}

			if (!result.hasUpdate) {
				this.latestInfo = null;
				this.setState({
					phase: "idle",
					latestVersion: result.info.version,
					releaseNote: result.info.releaseNote,
					earlierReleaseNotes: result.info.earlierReleaseNotes,
					progress: undefined,
					downloadedBytes: undefined,
					totalBytes: undefined,
					assetFileName: undefined,
					error: undefined,
				});
				return this.getState();
			}

			this.latestInfo = result.info;
			this.autoDownloadAttempts = 0;
			this.setState({
				phase: "available",
				latestVersion: result.info.version,
				releaseNote: result.info.releaseNote,
				earlierReleaseNotes: result.info.earlierReleaseNotes,
				assetFileName: result.info.assetFileName,
				totalBytes: result.info.totalBytes,
				progress: undefined,
				downloadedBytes: undefined,
				error: undefined,
			});
			this.scheduleAutoDownload(this.autoDownloadDelayMs);
		} catch (error) {
			console.error("[updater] check failed", error);
			// 必须是 error：界面把 idle 显示成「已是最新版本」，检查失败时会误导用户。
			this.setState({
				phase: "error",
				error: this.translate(resolveUpdaterCheckErrorKey(error)),
			});
		}
		return this.getState();
	}

	async startDownload(options?: { auto?: boolean }): Promise<UpdaterState> {
		if (this.mode === "manual") return this.getState();
		const auto = options?.auto === true;
		if (this.state.phase === "downloading" || this.state.phase === "ready") return this.getState();
		if (this.mode === "development") {
			if (!auto) {
				this.setState({
					phase: "error",
					error: this.translate("updater.errors.developmentUnsupported"),
				});
			}
			return this.getState();
		}

		if (!auto) {
			this.autoDownloadOptOut = false;
			this.cancelScheduledAutoDownload();
		}
		if (!this.latestInfo) {
			await this.check();
			if (this.state.phase !== "available" || !this.latestInfo) return this.getState();
		}

		this.setState({
			phase: "downloading",
			progress: 0,
			downloadedBytes: 0,
			totalBytes: this.latestInfo.totalBytes,
			error: undefined,
		});

		const download = this.engine.downloadUpdate(
			(progress) => this.onProgress(progress),
			() => this.onStaging(),
		);
		this.activeDownload = download;
		this.resetDownloadStallTimer(download);
		try {
			const paths = await download.promise;
			if (this.activeDownload !== download) return this.getState();
			const downloadedPath = paths.at(-1);
			this.clearDownloadStallTimer();
			this.activeDownload = null;
			this.setState({
				phase: "ready",
				progress: 1,
				downloadedBytes: this.state.totalBytes,
				assetFileName: downloadedPath ? basename(downloadedPath) : this.state.assetFileName,
				error: undefined,
			});
		} catch (error) {
			if (this.activeDownload !== download) return this.getState();
			this.clearDownloadStallTimer();
			this.activeDownload = null;
			console.error("[updater] download failed", error);
			if (auto) {
				this.setState({
					phase: "available",
					progress: undefined,
					downloadedBytes: undefined,
					error: undefined,
				});
			} else {
				this.setState({
					phase: "error",
					error: this.translate("updater.errors.downloadFailed"),
				});
			}
		}
		return this.getState();
	}

	async install(): Promise<void> {
		if (this.state.phase !== "ready") return Promise.resolve();
		this.setState({ phase: "installing" });
		try {
			await this.engine.quitAndInstall();
		} catch (error) {
			console.error("[updater] install failed", error);
			this.setState({
				phase: "error",
				error: this.translate("updater.errors.installFailed"),
			});
		}
	}

	dismissReady(): void {
		if (this.state.phase === "ready") this.emit();
	}

	cancel(): void {
		if (this.state.phase === "ready" || this.state.phase === "installing") return;
		this.autoDownloadOptOut = true;
		this.cancelScheduledAutoDownload();
		const download = this.activeDownload;
		this.clearDownloadStallTimer();
		this.activeDownload = null;
		download?.cancel();
		this.latestInfo = null;
		this.setState({
			phase: "idle",
			latestVersion: undefined,
			releaseNote: undefined,
			earlierReleaseNotes: undefined,
			progress: undefined,
			downloadedBytes: undefined,
			totalBytes: undefined,
			assetFileName: undefined,
			error: undefined,
		});
	}

	/**
	 * 后台重查只在没有进行中的更新流程时发生：已经处于 available/downloading/ready/installing
	 * 时重查没有新信息，还会打断正在进行的下载状态。
	 */
	private async checkIfNotBusy(): Promise<void> {
		if (this.state.phase !== "idle" && this.state.phase !== "error") return;
		await this.check();
	}

	/**
	 * 机会性补查：系统唤醒、用户打开设置菜单等「此刻用户大概率在看应用」的时机调用。
	 * 触发源可能连发，因此与上一次检查间隔不足时直接跳过；补查后重新对齐周期，
	 * 避免刚查完又被积压的定时器再查一次。
	 */
	async syncInBackground(): Promise<void> {
		if (this.mode !== "in-app") return;
		if (Date.now() - this.lastCheckStartedAt < this.backgroundCheckMinGapMs) return;
		await this.checkIfNotBusy();
		this.schedulePeriodicCheck();
	}

	private schedulePeriodicCheck(): void {
		this.clearPeriodicCheckTimer();
		if (this.periodicCheckIntervalMs <= 0) return;
		const timer = setTimeout(() => {
			this.periodicCheckTimer = null;
			void this.runPeriodicCheck();
		}, this.periodicCheckIntervalMs);
		// 更新检查不应该单独把进程钉在事件循环里。
		timer.unref?.();
		this.periodicCheckTimer = timer;
	}

	private async runPeriodicCheck(): Promise<void> {
		await this.checkIfNotBusy();
		this.schedulePeriodicCheck();
	}

	private clearPeriodicCheckTimer(): void {
		if (!this.periodicCheckTimer) return;
		clearTimeout(this.periodicCheckTimer);
		this.periodicCheckTimer = null;
	}

	private onProgress(progress: { percent: number; transferred: number; total: number }): void {
		if (this.activeDownload) this.resetDownloadStallTimer(this.activeDownload);
		const now = Date.now();
		if (now - this.lastProgressEmitAt < 250 && progress.transferred < progress.total) return;
		this.lastProgressEmitAt = now;
		this.state = {
			...this.state,
			progress: Math.max(0, Math.min(1, progress.percent / 100)),
			downloadedBytes: progress.transferred,
			totalBytes: progress.total,
		};
		this.emit();
	}

	// 安装准备阶段没有进度事件，进度停在引擎给出的最后一个网络值（90%），
	// 与 Windows 的 Inno 阶段语义一致；这里只把停滞超时换成更长的兜底。
	private onStaging(): void {
		const download = this.activeDownload;
		if (!download || this.state.phase !== "downloading") return;
		this.resetDownloadStallTimer(download, this.stagingTimeoutMs);
	}

	private scheduleAutoDownload(delayMs: number): void {
		if (this.autoDownloadOptOut || this.autoDownloadTimer) return;
		this.autoDownloadTimer = setTimeout(() => {
			this.autoDownloadTimer = null;
			void this.runAutoDownload();
		}, delayMs);
	}

	private async runAutoDownload(): Promise<void> {
		if (this.state.phase !== "available") return;
		this.autoDownloadAttempts += 1;
		const result = await this.startDownload({ auto: true });
		if (result.phase === "ready" || this.autoDownloadOptOut) return;
		const retryDelay = this.autoDownloadRetryDelaysMs[this.autoDownloadAttempts - 1];
		if (retryDelay !== undefined) this.scheduleAutoDownload(retryDelay);
	}

	private cancelScheduledAutoDownload(): void {
		if (!this.autoDownloadTimer) return;
		clearTimeout(this.autoDownloadTimer);
		this.autoDownloadTimer = null;
	}

	private resetDownloadStallTimer(download: UpdateEngineDownload, timeoutMs = this.downloadStallTimeoutMs): void {
		this.clearDownloadStallTimer();
		this.downloadStallTimer = setTimeout(() => {
			if (this.activeDownload !== download) return;
			this.downloadStallTimer = null;
			this.activeDownload = null;
			download.cancel();
			this.setState({
				phase: "error",
				progress: undefined,
				downloadedBytes: undefined,
				error: this.translate("updater.errors.downloadFailed"),
			});
		}, timeoutMs);
	}

	private clearDownloadStallTimer(): void {
		if (!this.downloadStallTimer) return;
		clearTimeout(this.downloadStallTimer);
		this.downloadStallTimer = null;
	}

	private setState(patch: Partial<UpdaterState>): void {
		this.state = { ...this.state, ...patch };
		this.emit();
	}

	private emit(): void {
		const win = this.mainWindow;
		if (!win || win.isDestroyed()) return;
		win.webContents.send(EVENT_CHANNEL, this.state);
	}
}
