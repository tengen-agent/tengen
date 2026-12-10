import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 按需下载的资源包（语音模型、语音引擎、OCR 引擎等）的安装器。
 *
 * 一个资源包是一组固定长度与 SHA-256 的文件，安装到 `<root>/<pack.id>/`。下载先写入同级的
 * 临时目录，逐文件校验通过后再以 rename 原子发布；失败、取消或进程中断都不会留下
 * 被当作已安装的半成品。每个文件可以列出多个镜像地址，前一个失败时按顺序换下一个。
 */

export interface AssetPackFile {
	/** 安装目录内的文件名，不含路径分隔符。 */
	readonly name: string;
	readonly size: number;
	readonly sha256: string;
	/** 按优先级排列的下载地址；全部失败才算失败。 */
	readonly urls: readonly string[];
}

export interface AssetPack {
	readonly id: string;
	readonly files: readonly AssetPackFile[];
}

export type AssetPackFetch = (url: string, init: { signal: AbortSignal; redirect: "follow" }) => Promise<Response>;

export type AssetPackInstallErrorCode = "network" | "timeout" | "integrity" | "storage";
export type AssetPackInstallFailure = AssetPackInstallErrorCode | "cancelled";

export class AssetPackInstallError extends Error {
	constructor(
		readonly code: AssetPackInstallFailure,
		message: string,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = "AssetPackInstallError";
	}
}

export interface AssetPackDownloadTimeouts {
	/** 发起请求到收到响应头的上限。 */
	responseMs: number;
	/** 两次收到数据之间的上限；大文件按流量持续推进，不设置总时长上限。 */
	idleMs: number;
}

export const DEFAULT_ASSET_PACK_TIMEOUTS: AssetPackDownloadTimeouts = {
	responseMs: 30_000,
	idleMs: 30_000,
};

export interface InstallAssetPackOptions {
	pack: AssetPack;
	/** 资源包的父目录，安装结果为 `<root>/<pack.id>/`。 */
	root: string;
	/** 已发布目录内的安装记录文件名。 */
	recordFileName: string;
	fetch: AssetPackFetch;
	signal: AbortSignal;
	timeouts: AssetPackDownloadTimeouts;
	/** 已下载的累计字节数（跨所有文件）。 */
	onProgress: (downloadedBytes: number) => void;
}

interface AssetPackInstallRecord {
	id: string;
	files: { name: string; size: number; sha256: string }[];
}

export type AssetPackDiskState = "ready" | "missing" | "invalid";

export function assetPackTotalBytes(pack: AssetPack): number {
	return pack.files.reduce((total, file) => total + file.size, 0);
}

function installRecordFor(pack: AssetPack): AssetPackInstallRecord {
	return {
		id: pack.id,
		files: pack.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
	};
}

function stagingPrefix(pack: AssetPack): string {
	return `.${pack.id}.`;
}

function isNodeError(error: unknown, ...codes: string[]): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code: unknown }).code === "string" &&
		codes.includes((error as { code: string }).code)
	);
}

async function storageStep<T>(description: string, operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof AssetPackInstallError) throw error;
		throw new AssetPackInstallError("storage", `Failed to ${description}`, { cause: error });
	}
}

/**
 * 只读检查已发布目录：安装记录与当前清单一致、且每个文件长度正确才算就绪。
 * SHA-256 已在发布前校验，这里不重复对大文件做全量哈希。
 */
export async function inspectAssetPackDirectory(
	pack: AssetPack,
	directory: string,
	recordFileName: string,
): Promise<AssetPackDiskState> {
	try {
		const info = await stat(directory);
		if (!info.isDirectory()) return "invalid";
	} catch (error) {
		return isNodeError(error, "ENOENT", "ENOTDIR") ? "missing" : "invalid";
	}

	try {
		const record: unknown = JSON.parse(await readFile(join(directory, recordFileName), "utf8"));
		if (JSON.stringify(record) !== JSON.stringify(installRecordFor(pack))) return "invalid";
		const fileStats = await Promise.all(pack.files.map((file) => stat(join(directory, file.name))));
		return fileStats.every((info, index) => info.isFile() && info.size === pack.files[index]?.size)
			? "ready"
			: "invalid";
	} catch {
		return "invalid";
	}
}

/**
 * 清理上次未完成的临时目录或待删除目录（例如安装中进程被结束）。
 * 这些目录名带有前缀点与随机后缀，永远不会被当作已安装的资源包读取。
 */
export async function removeStaleAssetPackEntries(pack: AssetPack, root: string): Promise<void> {
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return;
		throw error;
	}
	const prefix = stagingPrefix(pack);
	await Promise.all(
		entries
			.filter((entry) => entry.startsWith(prefix))
			.map((entry) => rm(join(root, entry), { recursive: true, force: true, maxRetries: 3 })),
	);
}

/** 把目录原子地移出发布位置；Windows 上被占用的文件会让 rename 短暂失败，因此有限重试。 */
export async function retireAssetPackDirectory(pack: AssetPack, root: string): Promise<void> {
	const directory = join(root, pack.id);
	const retired = join(root, `${stagingPrefix(pack)}retired-${randomUUID()}`);
	for (let attempt = 0; ; attempt += 1) {
		try {
			await rename(directory, retired);
			break;
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return;
			if (attempt >= 4 || !isNodeError(error, "EBUSY", "EPERM", "EACCES")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
		}
	}
	await rm(retired, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

function cancelledError(cause?: unknown): AssetPackInstallError {
	return new AssetPackInstallError("cancelled", "Asset pack installation cancelled", { cause });
}

async function downloadFromUrl(
	url: string,
	file: AssetPackFile,
	target: string,
	options: InstallAssetPackOptions,
	onChunk: (bytes: number) => void,
): Promise<void> {
	const { signal, timeouts } = options;
	if (signal.aborted) throw cancelledError();

	const controller = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (ms: number): void => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, ms);
	};
	const forwardAbort = (): void => controller.abort();
	signal.addEventListener("abort", forwardAbort, { once: true });

	let handle: FileHandle | null = null;
	let reader: { cancel(): Promise<void> } | null = null;
	try {
		arm(timeouts.responseMs);
		const response = await options.fetch(url, { signal: controller.signal, redirect: "follow" });
		if (!response.ok || !response.body) {
			throw new AssetPackInstallError("network", `Unexpected HTTP ${response.status} for ${file.name}`);
		}

		handle = await storageStep(`create ${file.name}`, () => open(target, "wx"));
		const hash = createHash("sha256");
		let received = 0;
		const streamReader = response.body.getReader();
		reader = streamReader;
		for (;;) {
			arm(timeouts.idleMs);
			const { done, value } = await streamReader.read();
			if (done) break;
			const chunk: Uint8Array = value;
			received += chunk.byteLength;
			// 上限按清单长度执行：源返回的数据多于清单时立即中止，避免无界写盘。
			if (received > file.size) {
				throw new AssetPackInstallError("integrity", `${file.name} exceeds the expected size`);
			}
			hash.update(chunk);
			const writable = handle;
			await storageStep(`write ${file.name}`, () => writable.write(chunk));
			onChunk(chunk.byteLength);
		}
		if (received !== file.size) {
			throw new AssetPackInstallError("integrity", `${file.name} size mismatch (${received}/${file.size})`);
		}
		if (hash.digest("hex") !== file.sha256) {
			throw new AssetPackInstallError("integrity", `${file.name} checksum mismatch`);
		}
		const writable = handle;
		await storageStep(`flush ${file.name}`, () => writable.sync());
	} catch (error) {
		await reader?.cancel().catch(() => undefined);
		if (signal.aborted) throw cancelledError(error);
		if (timedOut) throw new AssetPackInstallError("timeout", `Timed out downloading ${file.name}`, { cause: error });
		if (error instanceof AssetPackInstallError) throw error;
		throw new AssetPackInstallError("network", `Failed to download ${file.name}`, { cause: error });
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", forwardAbort);
		controller.abort();
		await handle?.close().catch(() => undefined);
	}
}

/**
 * 依次尝试文件的各个镜像。换下一个镜像前删除已写入的部分文件并回退已上报的进度，
 * 所有镜像都失败时抛出最后一个错误；磁盘写入失败与取消不再尝试其他镜像。
 */
async function downloadFile(
	file: AssetPackFile,
	target: string,
	options: InstallAssetPackOptions,
	onChunk: (bytes: number) => void,
): Promise<void> {
	if (file.urls.length === 0) throw new AssetPackInstallError("network", `${file.name} has no download source`);
	let lastError: unknown;
	for (const url of file.urls) {
		let received = 0;
		try {
			await downloadFromUrl(url, file, target, options, (bytes) => {
				received += bytes;
				onChunk(bytes);
			});
			return;
		} catch (error) {
			lastError = error;
			if (error instanceof AssetPackInstallError && (error.code === "cancelled" || error.code === "storage")) {
				throw error;
			}
			onChunk(-received);
			await storageStep(`discard ${file.name}`, () => rm(target, { force: true }));
		}
	}
	throw lastError;
}

/**
 * 下载清单中的全部文件到安装目录旁的临时目录，逐个校验长度与 SHA-256，
 * 全部通过后再以 rename 发布完整目录。任何失败或取消都会删除临时目录，
 * 不会让部分下载成为已安装的资源包。
 */
export async function installAssetPack(options: InstallAssetPackOptions): Promise<void> {
	const { pack, root } = options;
	await storageStep("prepare the asset pack directory", async () => {
		await mkdir(root, { recursive: true });
		await removeStaleAssetPackEntries(pack, root);
	});

	const staging = join(root, `${stagingPrefix(pack)}download-${randomUUID()}`);
	await storageStep("create the staging directory", () => mkdir(staging));
	try {
		let downloaded = 0;
		options.onProgress(0);
		for (const file of pack.files) {
			await downloadFile(file, join(staging, file.name), options, (bytes) => {
				downloaded += bytes;
				options.onProgress(downloaded);
			});
		}
		await storageStep("write the install record", () =>
			writeFile(join(staging, options.recordFileName), JSON.stringify(installRecordFor(pack)), "utf8"),
		);
		if (options.signal.aborted) throw cancelledError();
		await storageStep("publish the asset pack", async () => {
			// 走到这里时现有目录一定不是有效安装（有效时不会发起安装），先移走再发布。
			await retireAssetPackDirectory(pack, root);
			await rename(staging, join(root, pack.id));
		});
	} catch (error) {
		await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
		throw error;
	}
}
