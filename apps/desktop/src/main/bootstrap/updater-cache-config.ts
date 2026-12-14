import { existsSync, readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import type { HttpExecutor } from "builder-util-runtime";
import type { ClientRequest } from "electron";
import electronUpdater, { type AppUpdater } from "electron-updater";

export const DEFAULT_UPDATER_CACHE_DIR_NAME = "tengen-updater";

interface AppUpdaterInternals {
	app?: {
		baseCachePath?: string;
	};
	httpExecutor?: HttpExecutor<ClientRequest> | null;
}

type PlatformUpdaterConstructor = new () => AppUpdater;

function pathModuleFor(targetPath: string): typeof posix | typeof win32 {
	return /^[A-Za-z]:[\\/]|^\\\\/.test(targetPath) || targetPath.includes("\\") ? win32 : posix;
}

/**
 * electron-updater 通过 `path.join(app.baseCachePath, updaterCacheDirName)` 计算实际下载缓存目录。
 * 当目标路径末尾已是 `tengen-updater` 时取其父目录，避免出现 `tengen-updater/tengen-updater` 双层嵌套；
 * 其他自定义路径直接作为 `baseCachePath`（最终缓存落在 `<targetCacheDir>/tengen-updater`）。
 */
export function resolveElectronUpdaterBaseCachePath(
	targetCacheDir: string,
	updaterCacheDirName: string = DEFAULT_UPDATER_CACHE_DIR_NAME,
): string {
	const cleaned = targetCacheDir.replace(/[\\/]+$/, "");
	const pathImpl = pathModuleFor(cleaned);
	if (pathImpl.basename(cleaned).toLowerCase() === updaterCacheDirName.toLowerCase()) {
		return pathImpl.dirname(cleaned);
	}
	return cleaned;
}

export function resolveEffectiveElectronUpdaterCacheDir(
	targetCacheDir: string,
	updaterCacheDirName: string = DEFAULT_UPDATER_CACHE_DIR_NAME,
): string {
	return join(resolveElectronUpdaterBaseCachePath(targetCacheDir, updaterCacheDirName), updaterCacheDirName);
}

function resolvePlatformUpdaterConstructor(
	platform: NodeJS.Platform,
	resourcesPath?: string,
): PlatformUpdaterConstructor {
	const { NsisUpdater, MacUpdater, AppImageUpdater, DebUpdater, RpmUpdater, PacmanUpdater } = electronUpdater;

	if (platform === "win32") return NsisUpdater;
	if (platform === "darwin") return MacUpdater;

	if (resourcesPath) {
		const identityPath = join(resourcesPath, "package-type");
		if (existsSync(identityPath)) {
			try {
				const fileType = readFileSync(identityPath, "utf8").trim();
				if (fileType === "deb") return DebUpdater;
				if (fileType === "rpm") return RpmUpdater;
				if (fileType === "pacman") return PacmanUpdater;
			} catch {
				// 回退 AppImageUpdater，与 electron-updater 默认策略一致。
			}
		}
	}
	return AppImageUpdater;
}

/**
 * 通过官方无参构造让 electron-updater 原生创建 `ElectronAppAdapter` 与 `ElectronHttpExecutor`，
 * 仅在实例上覆写 `app.baseCachePath`。
 *
 * 这样可以同时避免：
 * 1. 传入自定义 `app` adapter 时构造器将 `httpExecutor` 置为 `null`；
 * 2. 直接 `require("electron-updater/out/electronHttpExecutor.js")` 带来的内部路径升级风险。
 */
function applyUpdaterBaseCachePath(updater: AppUpdater, baseCachePath: string): AppUpdater {
	const internal = updater as AppUpdater & AppUpdaterInternals;
	if (!internal.app || typeof internal.app !== "object") {
		throw new Error("[updater] electron-updater instance is missing app adapter");
	}
	if (internal.httpExecutor == null) {
		throw new Error("[updater] electron-updater instance is missing httpExecutor");
	}
	Object.defineProperty(internal.app, "baseCachePath", {
		configurable: true,
		enumerable: true,
		get: () => baseCachePath,
	});
	return updater;
}

export interface CreateConfiguredUpdaterOptions {
	readonly targetCacheDir: string;
	readonly platform?: NodeJS.Platform;
	readonly resourcesPath?: string;
	readonly updaterCacheDirName?: string;
}

/**
 * 构造绑定自定义缓存目录的 electron-updater 实例。
 * 保持与 electron-updater 默认 `doLoadAutoUpdater()` 相同的平台分派逻辑。
 */
export function createConfiguredElectronUpdater(options: CreateConfiguredUpdaterOptions): AppUpdater {
	const platform = options.platform ?? process.platform;
	const baseCachePath = resolveElectronUpdaterBaseCachePath(
		options.targetCacheDir,
		options.updaterCacheDirName ?? DEFAULT_UPDATER_CACHE_DIR_NAME,
	);
	const UpdaterCtor = resolvePlatformUpdaterConstructor(platform, options.resourcesPath ?? process.resourcesPath);
	return applyUpdaterBaseCachePath(new UpdaterCtor(), baseCachePath);
}
