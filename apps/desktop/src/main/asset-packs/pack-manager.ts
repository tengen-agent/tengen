import { join } from "node:path";
import {
	type AssetPack,
	type AssetPackDiskState,
	type AssetPackDownloadTimeouts,
	type AssetPackFetch,
	AssetPackInstallError,
	type AssetPackInstallErrorCode,
	assetPackTotalBytes,
	DEFAULT_ASSET_PACK_TIMEOUTS,
	inspectAssetPackDirectory,
	installAssetPack,
	retireAssetPackDirectory,
} from "./pack-installer.js";

const PROGRESS_EVENT_INTERVAL_MS = 250;

/** 一个资源包及其安装位置：`<root>/<pack.id>/`，目录内以 `recordFileName` 记录安装清单。 */
export interface AssetPackSlot {
	readonly pack: AssetPack;
	readonly root: string;
	readonly recordFileName: string;
}

/**
 * 一组资源包对用户呈现为一个可安装的功能（例如语音的「引擎 + 模型」）。
 *
 * - `not-installed`：至少一个资源包缺失；`damaged` 为 true 表示存在文件但损坏或与当前清单不匹配。
 * - `downloading`：正在下载，`downloadedBytes / totalBytes` 为进度。
 * - `failed`：最近一次下载失败，磁盘上没有被写入半成品，可直接重试。
 * - 取消下载不产生独立状态，而是回到 `not-installed` 或原来的 `ready`。
 *
 * `totalBytes` 在未就绪时只计算仍需下载的资源包，就绪或不支持时为全部资源包的总量。
 */
export interface AssetPackSetState {
	supported: boolean;
	phase: "unsupported" | "not-installed" | "downloading" | "ready" | "failed";
	totalBytes: number;
	downloadedBytes?: number;
	damaged?: boolean;
	errorCode?: AssetPackInstallErrorCode;
}

export interface AssetPackManagerOptions {
	/** 安装顺序即数组顺序。 */
	slots: readonly AssetPackSlot[];
	/** 为 false 时不读磁盘、不访问网络，状态恒为 `unsupported`。 */
	supported: boolean;
	fetch?: AssetPackFetch;
	timeouts?: AssetPackDownloadTimeouts;
	now?: () => number;
	onInstallFailed?: (error: unknown) => void;
}

interface ActiveInstallation {
	controller: AbortController;
	downloadedBytes: number;
	totalBytes: number;
	promise: Promise<AssetPackSetState>;
}

/**
 * 按需资源包的唯一状态所有者：检查用户目录中的安装、执行显式下载、取消与移除。
 *
 * 只有 {@link install} 会访问网络，且只下载缺失或损坏的资源包；状态查询只读本地文件。
 * 同一时刻只运行一个安装任务，重复调用复用进行中的任务。
 */
export class AssetPackManager {
	readonly supported: boolean;
	private readonly slots: readonly AssetPackSlot[];
	private readonly fetchPack: AssetPackFetch;
	private readonly timeouts: AssetPackDownloadTimeouts;
	private readonly now: () => number;
	private readonly onInstallFailed: (error: unknown) => void;
	private readonly listeners = new Set<(state: AssetPackSetState) => void>();
	private installation: ActiveInstallation | null = null;
	private failure: AssetPackInstallErrorCode | null = null;
	private lastProgressEventAt = Number.NEGATIVE_INFINITY;

	constructor(options: AssetPackManagerOptions) {
		if (options.slots.length === 0) throw new Error("AssetPackManager needs at least one asset pack");
		this.slots = options.slots;
		this.supported = options.supported;
		this.fetchPack = options.fetch ?? ((url, init) => fetch(url, init));
		this.timeouts = options.timeouts ?? DEFAULT_ASSET_PACK_TIMEOUTS;
		this.now = options.now ?? Date.now;
		this.onInstallFailed = options.onInstallFailed ?? (() => undefined);
	}

	directoryOf(pack: AssetPack): string {
		const slot = this.slots.find((candidate) => candidate.pack === pack);
		if (!slot) throw new Error(`Unknown asset pack: ${pack.id}`);
		return join(slot.root, slot.pack.id);
	}

	onStateChange(listener: (state: AssetPackSetState) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** 所有资源包的磁盘状态汇总：全部就绪为 ready，任一损坏为 invalid，否则为 missing。 */
	async inspect(): Promise<AssetPackDiskState> {
		const disks = await this.inspectAll();
		if (disks.every(({ disk }) => disk === "ready")) return "ready";
		return disks.some(({ disk }) => disk === "invalid") ? "invalid" : "missing";
	}

	async getState(): Promise<AssetPackSetState> {
		if (!this.supported) return this.state("unsupported", this.fullBytes());
		if (this.installation) return this.downloadingState(this.installation);

		const pending = (await this.inspectAll()).filter(({ disk }) => disk !== "ready");
		if (pending.length === 0) return this.state("ready", this.fullBytes());
		const totalBytes = pending.reduce((total, { slot }) => total + assetPackTotalBytes(slot.pack), 0);
		const damaged = pending.some(({ disk }) => disk === "invalid");
		const base = this.failure
			? { ...this.state("failed", totalBytes), errorCode: this.failure }
			: this.state("not-installed", totalBytes);
		return damaged ? { ...base, damaged } : base;
	}

	install(): Promise<AssetPackSetState> {
		if (!this.supported) return this.getState();
		if (this.installation) return this.installation.promise;

		const installation: ActiveInstallation = {
			controller: new AbortController(),
			downloadedBytes: 0,
			totalBytes: this.fullBytes(),
			promise: Promise.resolve(this.state("downloading", this.fullBytes())),
		};
		this.installation = installation;
		installation.promise = this.runInstallation(installation);
		return installation.promise;
	}

	async cancelInstall(): Promise<AssetPackSetState> {
		const installation = this.installation;
		if (!installation) return this.getState();
		installation.controller.abort();
		return installation.promise;
	}

	/**
	 * 移除全部资源包。调用方必须先释放正在使用这些文件的进程。
	 * 目录先被原子地移出发布位置，因此即使后续清理失败也不会留下“半个已安装资源包”。
	 */
	async remove(): Promise<AssetPackSetState> {
		if (this.installation) await this.cancelInstall();
		this.failure = null;
		if (this.supported) {
			for (const slot of this.slots) await retireAssetPackDirectory(slot.pack, slot.root);
		}
		const state = await this.getState();
		this.emit(state);
		return state;
	}

	dispose(): void {
		this.installation?.controller.abort();
		this.listeners.clear();
	}

	private async runInstallation(installation: ActiveInstallation): Promise<AssetPackSetState> {
		try {
			const pending = (await this.inspectAll()).filter(({ disk }) => disk !== "ready").map(({ slot }) => slot);
			if (pending.length === 0) return await this.settle(installation);
			installation.totalBytes = pending.reduce((total, slot) => total + assetPackTotalBytes(slot.pack), 0);
			this.failure = null;
			this.lastProgressEventAt = Number.NEGATIVE_INFINITY;
			this.emit(this.downloadingState(installation));
			let completedBytes = 0;
			for (const slot of pending) {
				await installAssetPack({
					pack: slot.pack,
					root: slot.root,
					recordFileName: slot.recordFileName,
					fetch: this.fetchPack,
					signal: installation.controller.signal,
					timeouts: this.timeouts,
					onProgress: (downloadedBytes) => {
						installation.downloadedBytes = completedBytes + downloadedBytes;
						this.emitProgress(installation);
					},
				});
				completedBytes += assetPackTotalBytes(slot.pack);
			}
		} catch (error) {
			const code = error instanceof AssetPackInstallError ? error.code : "storage";
			if (code !== "cancelled") {
				this.failure = code;
				this.onInstallFailed(error);
			}
		}
		return this.settle(installation);
	}

	private async settle(installation: ActiveInstallation): Promise<AssetPackSetState> {
		if (this.installation === installation) this.installation = null;
		const state = await this.getState();
		this.emit(state);
		return state;
	}

	private emitProgress(installation: ActiveInstallation): void {
		const now = this.now();
		const complete = installation.downloadedBytes >= installation.totalBytes;
		if (!complete && now - this.lastProgressEventAt < PROGRESS_EVENT_INTERVAL_MS) return;
		this.lastProgressEventAt = now;
		this.emit(this.downloadingState(installation));
	}

	private emit(state: AssetPackSetState): void {
		for (const listener of this.listeners) listener(state);
	}

	private inspectAll(): Promise<{ slot: AssetPackSlot; disk: AssetPackDiskState }[]> {
		return Promise.all(
			this.slots.map(async (slot) => ({
				slot,
				disk: await inspectAssetPackDirectory(slot.pack, join(slot.root, slot.pack.id), slot.recordFileName),
			})),
		);
	}

	private fullBytes(): number {
		return this.slots.reduce((total, slot) => total + assetPackTotalBytes(slot.pack), 0);
	}

	private downloadingState(installation: ActiveInstallation): AssetPackSetState {
		return { ...this.state("downloading", installation.totalBytes), downloadedBytes: installation.downloadedBytes };
	}

	private state(phase: AssetPackSetState["phase"], totalBytes: number): AssetPackSetState {
		return { supported: this.supported, phase, totalBytes };
	}
}
