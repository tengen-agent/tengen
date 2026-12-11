import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	BOOTSTRAP_PROTECTED_FILES,
	type BootstrapResolveOptions,
	type LegacyCleanupKind,
	type LegacyCleanupRecord,
	readTengenBootstrapPointer,
	writeTengenBootstrapPointer,
} from "@tengen/action-rpc";

export const LEGACY_USERDATA_MIGRATED_MARKER = ".migrated-from-legacy";

/** 可自动重建的 Chromium 缓存、单实例锁与同目录引导文件，绝不随核心状态搬移。 */
export const LEGACY_USERDATA_SKIP_ENTRIES: ReadonlySet<string> = new Set([
	"Cache",
	"Code Cache",
	"GPUCache",
	"DawnGraphiteCache",
	"DawnWebGPUCache",
	"ShaderCache",
	"Crashpad",
	"blob_storage",
	"SingletonLock",
	"SingletonCookie",
	"SingletonSocket",
	"lockfile",
	...BOOTSTRAP_PROTECTED_FILES,
]);

/** 判定旧系统 userData 目录是否包含需要迁入的老用户数据。 */
const LEGACY_USERDATA_CORE_INDICATORS: readonly string[] = [
	"Local State",
	"Preferences",
	"Local Storage",
	"IndexedDB",
	"Session Storage",
	"Network",
	"window-placement.json",
];

export function normalizePathForCompare(value: string): string {
	const resolved = resolve(value);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function sameNormalizedPath(left: string, right: string): boolean {
	return normalizePathForCompare(left) === normalizePathForCompare(right);
}

export interface RedirectUserDataDecisionInput {
	readonly isCliMode: boolean;
	readonly isPackaged: boolean;
	readonly argv: readonly string[];
	readonly env: NodeJS.ProcessEnv;
}

export function hasExplicitUserDataArg(argv: readonly string[]): boolean {
	return argv.some((arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="));
}

/**
 * 正式版 GUI 启动时是否应将 Electron userData 收敛到 `<TengenHome>/electron-user-data`。
 * CLI 模式、已显式传 `--user-data-dir` / `TENGEN_DESKTOP_USER_DATA_DIR`（开发/E2E/UI 验证）均保持现状。
 */
export function shouldRedirectPackagedUserData(input: RedirectUserDataDecisionInput): boolean {
	if (input.isCliMode) return false;
	if (hasExplicitUserDataArg(input.argv)) return false;
	if (input.env.TENGEN_DESKTOP_USER_DATA_DIR?.trim()) return false;
	if (!input.isPackaged && input.env.TENGEN_CONFIG_DIR?.trim()) return false;
	return true;
}

/** 去重追加一条待清理的迁移残留记录到引导指针文件。 */
export function appendLegacyCleanupRecord(
	input: {
		readonly kind: LegacyCleanupKind;
		readonly path: string;
		readonly preserveBootstrapFiles?: boolean;
		readonly migratedAt?: string;
	},
	options: BootstrapResolveOptions = {},
): LegacyCleanupRecord {
	const existing = readTengenBootstrapPointer(options);
	const currentItems = existing?.legacyCleanupItems ?? [];
	const targetKey = normalizePathForCompare(input.path);
	const duplicate = currentItems.find(
		(item) => item.kind === input.kind && normalizePathForCompare(item.path) === targetKey,
	);
	if (duplicate) return duplicate;

	const record: LegacyCleanupRecord = {
		id: randomUUID(),
		kind: input.kind,
		path: resolve(input.path),
		migratedAt: input.migratedAt ?? new Date().toISOString(),
		...(input.preserveBootstrapFiles ? { preserveBootstrapFiles: true } : {}),
	};
	writeTengenBootstrapPointer(
		{
			tengenHome: existing?.tengenHome,
			updateDirsFollowHome: existing?.updateDirsFollowHome,
			updateCacheDir: existing?.updateCacheDir,
			updateStoreRoot: existing?.updateStoreRoot,
			legacyCleanupItems: [...currentItems, record],
		},
		options,
	);
	return record;
}

export interface MigrateLegacyUserDataInput {
	readonly legacyUserDataDir: string;
	readonly targetUserDataDir: string;
	readonly bootstrapOptions?: BootstrapResolveOptions;
	readonly now?: () => string;
}

export type MigrateLegacyUserDataResult =
	| { readonly status: "skipped-same-dir" }
	| { readonly status: "already-migrated" }
	| { readonly status: "fresh-initialized" }
	| {
			readonly status: "migrated";
			readonly copiedEntries: readonly string[];
			readonly cleanupRecord: LegacyCleanupRecord;
	  };

/**
 * 老用户升级后首次启动时，将旧系统 userData（如 `%APPDATA%\Tengen`）中的核心状态
 * （含 `Local State`、`Cookies`、`Local Storage`、`IndexedDB`、`window-placement.json`）
 * 单向复制到 `<TengenHome>/electron-user-data`，跳过大缓存，不删除旧目录，而是登记到残留清单。
 */
export function migrateLegacyUserDataIfNeeded(input: MigrateLegacyUserDataInput): MigrateLegacyUserDataResult {
	const { legacyUserDataDir, targetUserDataDir, bootstrapOptions } = input;
	if (sameNormalizedPath(legacyUserDataDir, targetUserDataDir)) {
		return { status: "skipped-same-dir" };
	}

	const markerPath = join(targetUserDataDir, LEGACY_USERDATA_MIGRATED_MARKER);
	if (existsSync(markerPath)) {
		return { status: "already-migrated" };
	}

	const nowIso = (input.now ?? (() => new Date().toISOString()))();
	const hasLegacyData =
		existsSync(legacyUserDataDir) &&
		LEGACY_USERDATA_CORE_INDICATORS.some((indicator) => existsSync(join(legacyUserDataDir, indicator)));

	mkdirSync(targetUserDataDir, { recursive: true });
	if (!hasLegacyData) {
		writeFileSync(markerPath, `${JSON.stringify({ schemaVersion: 1, migratedAt: nowIso, source: null })}\n`, "utf8");
		return { status: "fresh-initialized" };
	}

	const copiedEntries: string[] = [];
	for (const entry of readdirSync(legacyUserDataDir, { withFileTypes: true })) {
		if (LEGACY_USERDATA_SKIP_ENTRIES.has(entry.name)) continue;
		const sourcePath = join(legacyUserDataDir, entry.name);
		const targetPath = join(targetUserDataDir, entry.name);
		// 目标已存在时不覆盖，保护已有状态。
		if (existsSync(targetPath)) continue;
		cpSync(sourcePath, targetPath, { recursive: true, force: false, errorOnExist: false });
		copiedEntries.push(entry.name);
	}

	writeFileSync(
		markerPath,
		`${JSON.stringify({ schemaVersion: 1, migratedAt: nowIso, source: legacyUserDataDir, copiedEntries })}\n`,
		"utf8",
	);

	// 旧 userData 可能与 home-pointer.json 共处 `%APPDATA%\Tengen`，必须标记保护引导文件。
	const cleanupRecord = appendLegacyCleanupRecord(
		{
			kind: "legacy-user-data",
			path: legacyUserDataDir,
			preserveBootstrapFiles: true,
			migratedAt: nowIso,
		},
		bootstrapOptions,
	);

	return { status: "migrated", copiedEntries, cleanupRecord };
}
