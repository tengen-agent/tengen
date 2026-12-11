import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const BOOTSTRAP_DIR_NAME = "Tengen";
export const BOOTSTRAP_POINTER_FILE_NAME = "home-pointer.json";
export const PENDING_MIGRATION_FILE_NAME = "pending-migration.json";
export const BOOTSTRAP_POINTER_SCHEMA_VERSION = 1;
export const PENDING_MIGRATION_SCHEMA_VERSION = 1;

/**
 * 清理旧版 Electron userData（Windows 下同样位于 `%APPDATA%\Tengen`）时必须保留的引导文件。
 * 任何清理逻辑都不得删除这里列出的文件名。
 */
export const BOOTSTRAP_PROTECTED_FILES: ReadonlySet<string> = new Set([
	BOOTSTRAP_POINTER_FILE_NAME,
	PENDING_MIGRATION_FILE_NAME,
]);

/** 仅用于测试或显式隔离引导文件目录；正常运行时走各平台标准 UserConfigDir。 */
export const TENGEN_BOOTSTRAP_CONFIG_DIR_ENV = "TENGEN_BOOTSTRAP_CONFIG_DIR";

export type LegacyCleanupKind = "tengen-home" | "legacy-user-data" | "update-cache" | "update-store";

export interface LegacyCleanupRecord {
	readonly id: string;
	readonly kind: LegacyCleanupKind;
	readonly path: string;
	readonly migratedAt: string;
	/** 为 true 时按子项清理并跳过 BOOTSTRAP_PROTECTED_FILES，避免误删位于同目录的引导指针。 */
	readonly preserveBootstrapFiles?: boolean;
}

export interface TengenBootstrapPointer {
	readonly schemaVersion: typeof BOOTSTRAP_POINTER_SCHEMA_VERSION;
	readonly tengenHome?: string;
	readonly updateDirsFollowHome?: boolean;
	readonly updateCacheDir?: string;
	readonly updateStoreRoot?: string;
	readonly legacyCleanupItems?: readonly LegacyCleanupRecord[];
	readonly updatedAt: string;
}

export type HomeMigrationMode = "copy-and-switch" | "switch-existing";

export interface PendingHomeMigration {
	readonly schemaVersion: typeof PENDING_MIGRATION_SCHEMA_VERSION;
	readonly fromHome: string;
	readonly toHome: string;
	readonly mode: HomeMigrationMode;
	readonly updateDirsFollowHome: boolean;
	readonly legacyUserDataDir?: string;
	readonly createdAt: string;
}

export interface BootstrapResolveOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
}

const VALID_CLEANUP_KINDS: ReadonlySet<string> = new Set<LegacyCleanupKind>([
	"tengen-home",
	"legacy-user-data",
	"update-cache",
	"update-store",
]);

function expandTildeWithHome(value: string, home: string): string {
	if (value === "~") return home;
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
	return value;
}

/** 与 Go `os.UserConfigDir()` 对齐的各平台用户配置目录。 */
export function getUserConfigBaseDir(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.homeDir ?? homedir();
	if (platform === "win32") {
		const appData = env.APPDATA?.trim();
		return appData || join(home, "AppData", "Roaming");
	}
	if (platform === "darwin") {
		return join(home, "Library", "Application Support");
	}
	const xdgConfig = env.XDG_CONFIG_HOME?.trim();
	return xdgConfig || join(home, ".config");
}

export function getBootstrapDirectory(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const explicit = env[TENGEN_BOOTSTRAP_CONFIG_DIR_ENV]?.trim();
	if (explicit) return expandTildeWithHome(explicit, home);
	return join(getUserConfigBaseDir(options), BOOTSTRAP_DIR_NAME);
}

export function getBootstrapPointerFilePath(options: BootstrapResolveOptions = {}): string {
	return join(getBootstrapDirectory(options), BOOTSTRAP_POINTER_FILE_NAME);
}

export function getPendingMigrationFilePath(options: BootstrapResolveOptions = {}): string {
	return join(getBootstrapDirectory(options), PENDING_MIGRATION_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseCleanupRecord(value: unknown): LegacyCleanupRecord | undefined {
	if (!isRecord(value)) return undefined;
	const id = nonEmptyString(value.id);
	const kind = nonEmptyString(value.kind);
	const path = nonEmptyString(value.path);
	const migratedAt = nonEmptyString(value.migratedAt);
	if (!id || !kind || !VALID_CLEANUP_KINDS.has(kind) || !path || !migratedAt) return undefined;
	return {
		id,
		kind: kind as LegacyCleanupKind,
		path,
		migratedAt,
		...(value.preserveBootstrapFiles === true ? { preserveBootstrapFiles: true } : {}),
	};
}

export function parseTengenBootstrapPointer(value: unknown): TengenBootstrapPointer | null {
	if (!isRecord(value) || value.schemaVersion !== BOOTSTRAP_POINTER_SCHEMA_VERSION) return null;
	const tengenHome = nonEmptyString(value.tengenHome);
	const updateCacheDir = nonEmptyString(value.updateCacheDir);
	const updateStoreRoot = nonEmptyString(value.updateStoreRoot);
	const updatedAt = nonEmptyString(value.updatedAt) ?? new Date(0).toISOString();
	const updateDirsFollowHome =
		typeof value.updateDirsFollowHome === "boolean" ? value.updateDirsFollowHome : undefined;
	const rawCleanup = Array.isArray(value.legacyCleanupItems) ? value.legacyCleanupItems : undefined;
	const legacyCleanupItems = rawCleanup
		?.map((entry) => parseCleanupRecord(entry))
		.filter((entry): entry is LegacyCleanupRecord => entry !== undefined);
	return {
		schemaVersion: BOOTSTRAP_POINTER_SCHEMA_VERSION,
		...(tengenHome ? { tengenHome } : {}),
		...(updateDirsFollowHome !== undefined ? { updateDirsFollowHome } : {}),
		...(updateCacheDir ? { updateCacheDir } : {}),
		...(updateStoreRoot ? { updateStoreRoot } : {}),
		...(legacyCleanupItems && legacyCleanupItems.length > 0 ? { legacyCleanupItems } : {}),
		updatedAt,
	};
}

export function readTengenBootstrapPointer(options: BootstrapResolveOptions = {}): TengenBootstrapPointer | null {
	const filePath = getBootstrapPointerFilePath(options);
	if (!existsSync(filePath)) return null;
	try {
		const raw = readFileSync(filePath, "utf8");
		return parseTengenBootstrapPointer(JSON.parse(raw) as unknown);
	} catch {
		return null;
	}
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	try {
		renameSync(tmpPath, filePath);
	} catch (error) {
		const code = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
		if (code !== "EEXIST" && code !== "EPERM") {
			rmSync(tmpPath, { force: true });
			throw error;
		}
		rmSync(filePath, { force: true });
		renameSync(tmpPath, filePath);
	}
}

export function writeTengenBootstrapPointer(
	pointer: Omit<TengenBootstrapPointer, "schemaVersion" | "updatedAt"> & { updatedAt?: string },
	options: BootstrapResolveOptions = {},
): TengenBootstrapPointer {
	const normalized: TengenBootstrapPointer = {
		schemaVersion: BOOTSTRAP_POINTER_SCHEMA_VERSION,
		...(pointer.tengenHome?.trim() ? { tengenHome: pointer.tengenHome.trim() } : {}),
		...(pointer.updateDirsFollowHome !== undefined ? { updateDirsFollowHome: pointer.updateDirsFollowHome } : {}),
		...(pointer.updateCacheDir?.trim() ? { updateCacheDir: pointer.updateCacheDir.trim() } : {}),
		...(pointer.updateStoreRoot?.trim() ? { updateStoreRoot: pointer.updateStoreRoot.trim() } : {}),
		...(pointer.legacyCleanupItems && pointer.legacyCleanupItems.length > 0
			? { legacyCleanupItems: pointer.legacyCleanupItems }
			: {}),
		updatedAt: pointer.updatedAt ?? new Date().toISOString(),
	};
	writeJsonAtomicSync(getBootstrapPointerFilePath(options), normalized);
	return normalized;
}

export function parsePendingHomeMigration(value: unknown): PendingHomeMigration | null {
	if (!isRecord(value) || value.schemaVersion !== PENDING_MIGRATION_SCHEMA_VERSION) return null;
	const fromHome = nonEmptyString(value.fromHome);
	const toHome = nonEmptyString(value.toHome);
	const mode = value.mode === "copy-and-switch" || value.mode === "switch-existing" ? value.mode : undefined;
	const createdAt = nonEmptyString(value.createdAt);
	if (!fromHome || !toHome || !mode || !createdAt) return null;
	const legacyUserDataDir = nonEmptyString(value.legacyUserDataDir);
	return {
		schemaVersion: PENDING_MIGRATION_SCHEMA_VERSION,
		fromHome,
		toHome,
		mode,
		updateDirsFollowHome: value.updateDirsFollowHome !== false,
		...(legacyUserDataDir ? { legacyUserDataDir } : {}),
		createdAt,
	};
}

export function readPendingHomeMigration(options: BootstrapResolveOptions = {}): PendingHomeMigration | null {
	const filePath = getPendingMigrationFilePath(options);
	if (!existsSync(filePath)) return null;
	try {
		const raw = readFileSync(filePath, "utf8");
		return parsePendingHomeMigration(JSON.parse(raw) as unknown);
	} catch {
		return null;
	}
}

export function writePendingHomeMigration(
	plan: Omit<PendingHomeMigration, "schemaVersion" | "createdAt"> & { createdAt?: string },
	options: BootstrapResolveOptions = {},
): PendingHomeMigration {
	const normalized: PendingHomeMigration = {
		schemaVersion: PENDING_MIGRATION_SCHEMA_VERSION,
		fromHome: plan.fromHome.trim(),
		toHome: plan.toHome.trim(),
		mode: plan.mode,
		updateDirsFollowHome: plan.updateDirsFollowHome,
		...(plan.legacyUserDataDir?.trim() ? { legacyUserDataDir: plan.legacyUserDataDir.trim() } : {}),
		createdAt: plan.createdAt ?? new Date().toISOString(),
	};
	writeJsonAtomicSync(getPendingMigrationFilePath(options), normalized);
	return normalized;
}

export function clearPendingHomeMigration(options: BootstrapResolveOptions = {}): void {
	rmSync(getPendingMigrationFilePath(options), { force: true });
}

export function getDefaultUpdateCacheDir(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.homeDir ?? homedir();
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
		return join(localAppData, "tengen-updater");
	}
	if (platform === "darwin") {
		return join(home, "Library", "Caches", "tengen-updater");
	}
	const xdgCache = env.XDG_CACHE_HOME?.trim() || join(home, ".cache");
	return join(xdgCache, "tengen-updater");
}

export function getDefaultWindowsUpdateStoreRoot(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
	return join(localAppData, "Tengen");
}

export function resolveUpdateCacheDir(resolvedTengenHome: string, options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	// TENGEN_CONFIG_DIR 隔离态（dev/E2E）不读正式版引导指针。
	if (env.TENGEN_CONFIG_DIR?.trim() && !env.TENGEN_HOME?.trim()) {
		return getDefaultUpdateCacheDir(options);
	}
	const pointer = readTengenBootstrapPointer(options);
	if (pointer) {
		if (pointer.updateDirsFollowHome === false && pointer.updateCacheDir) {
			return expandTildeWithHome(pointer.updateCacheDir, home);
		}
		if (pointer.updateDirsFollowHome === true || pointer.tengenHome) {
			return join(resolvedTengenHome, "updates", "cache");
		}
		if (pointer.updateCacheDir) {
			return expandTildeWithHome(pointer.updateCacheDir, home);
		}
	}
	return getDefaultUpdateCacheDir(options);
}

export function resolveWindowsUpdateStoreRoot(
	resolvedTengenHome: string,
	options: BootstrapResolveOptions = {},
): string {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	if (env.TENGEN_CONFIG_DIR?.trim() && !env.TENGEN_HOME?.trim()) {
		return getDefaultWindowsUpdateStoreRoot(options);
	}
	const pointer = readTengenBootstrapPointer(options);
	if (pointer) {
		if (pointer.updateDirsFollowHome === false && pointer.updateStoreRoot) {
			return expandTildeWithHome(pointer.updateStoreRoot, home);
		}
		if (pointer.updateDirsFollowHome === true || pointer.tengenHome) {
			return join(resolvedTengenHome, "updates", "store");
		}
		if (pointer.updateStoreRoot) {
			return expandTildeWithHome(pointer.updateStoreRoot, home);
		}
	}
	return getDefaultWindowsUpdateStoreRoot(options);
}
