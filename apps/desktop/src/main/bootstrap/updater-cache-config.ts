import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, win32 } from "node:path";
import type { HttpExecutor } from "builder-util-runtime";
import type { App, AuthInfo, ClientRequest } from "electron";
import electronUpdater, { type AppUpdater } from "electron-updater";

export const DEFAULT_UPDATER_CACHE_DIR_NAME = "tengen-updater";

type ProxyLoginCallback = (authInfo: AuthInfo, callback: (username?: string, password?: string) => void) => void;

interface ElectronHttpExecutorModule {
	readonly ElectronHttpExecutor: new (proxyLoginCallback?: ProxyLoginCallback) => HttpExecutor<ClientRequest>;
}

const requireUpdaterInternal = createRequire(import.meta.url);

function loadElectronHttpExecutor(): ElectronHttpExecutorModule["ElectronHttpExecutor"] {
	const mod = requireUpdaterInternal("electron-updater/out/electronHttpExecutor.js") as ElectronHttpExecutorModule;
	return mod.ElectronHttpExecutor;
}

/**
 * electron-updater 在构造器收到自定义 `app` adapter 时会把 `this.httpExecutor` 置为 `null`
 * （仅在 `app == null` 分支初始化默认 `ElectronHttpExecutor`），导致后续检查更新和下载直接抛空指针。
 * 这里补齐与默认构造路径一致的 `ElectronHttpExecutor` 并转发 `login` 事件。
 */
function ensureHttpExecutor(updater: AppUpdater): AppUpdater {
	const internal = updater as AppUpdater & { httpExecutor: HttpExecutor<ClientRequest> | null };
	if (internal.httpExecutor == null) {
		const ElectronHttpExecutor = loadElectronHttpExecutor();
		internal.httpExecutor = new ElectronHttpExecutor((authInfo, callback) => {
			updater.emit("login", authInfo, callback);
		});
	}
	return updater;
}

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

interface CustomElectronAppAdapter {
	readonly version: string;
	readonly name: string;
	readonly isPackaged: boolean;
	readonly appUpdateConfigPath: string;
	readonly userDataPath: string;
	readonly baseCachePath: string;
	whenReady(): Promise<void>;
	quit(): void;
	relaunch(): void;
	onQuit(handler: (exitCode: number) => void): void;
}

function createElectronAppAdapter(electronApp: App, baseCachePath: string): CustomElectronAppAdapter {
	return {
		whenReady: () => electronApp.whenReady(),
		get version() {
			return electronApp.getVersion();
		},
		get name() {
			return electronApp.getName();
		},
		get isPackaged() {
			return electronApp.isPackaged === true;
		},
		get appUpdateConfigPath() {
			return electronApp.isPackaged
				? join(process.resourcesPath, "app-update.yml")
				: join(electronApp.getAppPath(), "dev-app-update.yml");
		},
		get userDataPath() {
			return electronApp.getPath("userData");
		},
		get baseCachePath() {
			return baseCachePath;
		},
		quit: () => electronApp.quit(),
		relaunch: () => electronApp.relaunch(),
		onQuit: (handler: (exitCode: number) => void) => {
			electronApp.once("quit", (_event, exitCode) => handler(exitCode));
		},
	};
}

export interface CreateConfiguredUpdaterOptions {
	readonly electronApp: App;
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
	const adapter = createElectronAppAdapter(options.electronApp, baseCachePath);
	const { NsisUpdater, MacUpdater, AppImageUpdater, DebUpdater, RpmUpdater, PacmanUpdater } = electronUpdater;

	if (platform === "win32") {
		return ensureHttpExecutor(new NsisUpdater(undefined, adapter));
	}
	if (platform === "darwin") {
		return ensureHttpExecutor(new MacUpdater(undefined, adapter));
	}

	const resourcesPath = options.resourcesPath ?? process.resourcesPath;
	if (resourcesPath) {
		const identityPath = join(resourcesPath, "package-type");
		if (existsSync(identityPath)) {
			try {
				const fileType = readFileSync(identityPath, "utf8").trim();
				if (fileType === "deb") return ensureHttpExecutor(new DebUpdater(undefined, adapter));
				if (fileType === "rpm") return ensureHttpExecutor(new RpmUpdater(undefined, adapter));
				if (fileType === "pacman") return ensureHttpExecutor(new PacmanUpdater(undefined, adapter));
			} catch {
				// 回退 AppImageUpdater，与 electron-updater 默认策略一致。
			}
		}
	}
	return ensureHttpExecutor(new AppImageUpdater(undefined, adapter));
}
