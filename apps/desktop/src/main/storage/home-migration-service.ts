import { randomUUID } from "node:crypto";
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import {
	BOOTSTRAP_PROTECTED_FILES,
	type BootstrapResolveOptions,
	clearPendingHomeMigration,
	getTengenHomeEnvOverride,
	getTengenHomePath,
	type LegacyCleanupRecord,
	type PendingHomeMigration,
	readTengenBootstrapPointer,
	resolveUpdateCacheDir,
	resolveWindowsUpdateStoreRoot,
	writeTengenBootstrapPointer,
} from "@tengen/action-rpc";
import type {
	HomeMigrationPreflight,
	HomeMigrationReport,
	LegacyCleanupExecutionResult,
	StorageLegacyCleanupItem,
	StorageLocationOverview,
	UpdateCacheDirConfigRequest,
} from "../../shared/storage.js";
import {
	appendLegacyCleanupRecord,
	LEGACY_USERDATA_MIGRATED_MARKER,
	LEGACY_USERDATA_SKIP_ENTRIES,
	normalizePathForCompare,
	sameNormalizedPath,
} from "../bootstrap/legacy-userdata-migration.js";
import { migratePortableDataInHome } from "./portable-data-migrator.js";

const MIGRATION_STAGING_DIR = ".tengen-migration-staging";
const LAST_MIGRATION_REPORT_FILE = "last-migration-report.json";
const SPACE_SAFETY_MARGIN_MULTIPLIER = 1.2;
const SPACE_SAFETY_EXTRA_BYTES = 512 * 1024 * 1024;

/** 搬移时自动跳过的可重建缓存与运行期临时文件（相对 TENGEN_HOME，POSIX 斜杠）。 */
const SKIPPED_RELATIVE_PATHS: ReadonlySet<string> = new Set([
	"cache",
	"image-cache",
	"tmp",
	".storage-staging",
	"action-server.json",
	"runtimes/.npm-cache",
	"runtimes/.pip-cache",
	"electron-user-data/Cache",
	"electron-user-data/Code Cache",
	"electron-user-data/GPUCache",
	"electron-user-data/DawnGraphiteCache",
	"electron-user-data/DawnWebGPUCache",
	"electron-user-data/ShaderCache",
	"electron-user-data/Crashpad",
	"electron-user-data/blob_storage",
	"electron-user-data/SingletonLock",
	"electron-user-data/SingletonCookie",
	"electron-user-data/SingletonSocket",
	"electron-user-data/lockfile",
]);

function safeRealpath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

export function isDriveRootPath(target: string): boolean {
	const resolved = resolve(target);
	return parse(resolved).root === resolved;
}

export function isSameOrNestedPath(parent: string, child: string): boolean {
	const normalizedParent = normalizePathForCompare(safeRealpath(parent));
	const normalizedChild = normalizePathForCompare(safeRealpath(child));
	if (normalizedParent === normalizedChild) return true;
	const rel = relative(normalizedParent, normalizedChild);
	return rel !== "" && rel !== ".." && !rel.startsWith("..\\") && !rel.startsWith("../") && !isAbsolute(rel);
}

export function pathsOverlap(left: string, right: string): boolean {
	return isSameOrNestedPath(left, right) || isSameOrNestedPath(right, left);
}

export function hasExistingTengenData(dirPath: string): boolean {
	if (!existsSync(dirPath)) return false;
	return existsSync(join(dirPath, "desktop-config.json")) || existsSync(join(dirPath, "agent"));
}

function shouldSkipMigrationRelPath(relPosix: string): boolean {
	return SKIPPED_RELATIVE_PATHS.has(relPosix);
}

/** 计算目录占用字节数；可选跳过可重建缓存与保护文件。 */
export function measureDirectoryBytesSync(
	rootDir: string,
	options: {
		readonly skipMigrationCaches?: boolean;
		readonly skipProtectedBootstrapFiles?: boolean;
	} = {},
): number {
	if (!existsSync(rootDir)) return 0;
	let total = 0;
	const walk = (absDir: string, relPrefix: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(absDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (relPrefix === "" && options.skipProtectedBootstrapFiles && BOOTSTRAP_PROTECTED_FILES.has(entry.name)) {
				continue;
			}
			const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (options.skipMigrationCaches && shouldSkipMigrationRelPath(relPosix)) {
				continue;
			}
			const fullPath = join(absDir, entry.name);
			try {
				const st = lstatSync(fullPath);
				if (st.isSymbolicLink()) {
					total += st.size;
				} else if (st.isDirectory()) {
					walk(fullPath, relPosix);
				} else {
					total += st.size;
				}
			} catch {
				// 忽略无权或瞬时消失的条目
			}
		}
	};
	walk(rootDir, "");
	return total;
}

function findExistingAncestor(targetPath: string): string {
	let current = resolve(targetPath);
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

async function isTargetWritable(targetPath: string): Promise<boolean> {
	const existed = existsSync(targetPath);
	const probeDir = existed ? targetPath : findExistingAncestor(targetPath);
	const probeFile = join(probeDir, `.tengen-write-probe-${process.pid}-${Date.now()}`);
	try {
		await writeFile(probeFile, "ok", "utf8");
		await rm(probeFile, { force: true });
		return true;
	} catch {
		return false;
	}
}

async function queryAvailableDiskBytes(targetPath: string): Promise<number> {
	try {
		const ancestor = findExistingAncestor(targetPath);
		const info = await statfs(ancestor);
		return Number(info.bavail) * Number(info.bsize);
	} catch {
		return Number.MAX_SAFE_INTEGER;
	}
}

export interface PreflightMigrationDependencies {
	readonly currentHome: string;
	readonly installDir?: string;
	readonly legacyUserDataDir?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export async function preflightHomeMigration(
	targetInput: string,
	deps: PreflightMigrationDependencies,
): Promise<HomeMigrationPreflight> {
	const trimmed = targetInput.trim();
	const envOverride = getTengenHomeEnvOverride(deps.env ?? process.env);
	if (envOverride) {
		return {
			ok: false,
			targetPath: trimmed,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "env-override",
		};
	}

	if (!trimmed || !isAbsolute(trimmed)) {
		return {
			ok: false,
			targetPath: trimmed,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "invalid-path",
		};
	}

	const resolvedTarget = resolve(trimmed);
	if (isDriveRootPath(resolvedTarget)) {
		return {
			ok: false,
			targetPath: resolvedTarget,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "drive-root",
		};
	}

	if (sameNormalizedPath(deps.currentHome, resolvedTarget)) {
		return {
			ok: false,
			targetPath: resolvedTarget,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "same-path",
		};
	}

	if (pathsOverlap(deps.currentHome, resolvedTarget)) {
		return {
			ok: false,
			targetPath: resolvedTarget,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "nested-path",
		};
	}

	if (deps.installDir && pathsOverlap(deps.installDir, resolvedTarget)) {
		return {
			ok: false,
			targetPath: resolvedTarget,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "overlaps-install-dir",
		};
	}

	if (!(await isTargetWritable(resolvedTarget))) {
		return {
			ok: false,
			targetPath: resolvedTarget,
			requiredBytes: 0,
			availableBytes: 0,
			hasExistingTengenData: false,
			reason: "not-writable",
		};
	}

	const existingData = hasExistingTengenData(resolvedTarget);
	if (existsSync(resolvedTarget) && !existingData) {
		const entries = await readdir(resolvedTarget).catch(() => []);
		if (entries.length > 0) {
			return {
				ok: false,
				targetPath: resolvedTarget,
				requiredBytes: 0,
				availableBytes: await queryAvailableDiskBytes(resolvedTarget),
				hasExistingTengenData: false,
				reason: "target-not-empty",
			};
		}
	}

	let requiredBytes = measureDirectoryBytesSync(deps.currentHome, { skipMigrationCaches: true });
	if (
		deps.legacyUserDataDir &&
		existsSync(deps.legacyUserDataDir) &&
		!existsSync(join(deps.currentHome, "electron-user-data", LEGACY_USERDATA_MIGRATED_MARKER))
	) {
		requiredBytes += measureDirectoryBytesSync(deps.legacyUserDataDir, { skipProtectedBootstrapFiles: true });
	}
	const availableBytes = await queryAvailableDiskBytes(resolvedTarget);

	if (!existingData) {
		const needed = Math.ceil(requiredBytes * SPACE_SAFETY_MARGIN_MULTIPLIER) + SPACE_SAFETY_EXTRA_BYTES;
		if (availableBytes < needed) {
			return {
				ok: false,
				targetPath: resolvedTarget,
				requiredBytes,
				availableBytes,
				hasExistingTengenData: false,
				reason: "insufficient-space",
			};
		}
	}

	return {
		ok: true,
		targetPath: resolvedTarget,
		requiredBytes,
		availableBytes,
		hasExistingTengenData: existingData,
	};
}

export interface MigrationProgressEvent {
	readonly stage: "preparing" | "copying" | "rewriting" | "committing";
	readonly copiedBytes: number;
	readonly totalBytes: number;
	readonly copiedFiles: number;
	readonly currentItem?: string;
}

export interface ExecuteColdMigrationOptions {
	readonly bootstrapOptions?: BootstrapResolveOptions;
	readonly onProgress?: (progress: MigrationProgressEvent) => void;
	readonly now?: () => string;
}

function reportPathForHome(home: string): string {
	return join(home, "desktop-app", LAST_MIGRATION_REPORT_FILE);
}

export function readLastMigrationReport(home: string): HomeMigrationReport | null {
	const filePath = reportPathForHome(home);
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as HomeMigrationReport;
	} catch {
		return null;
	}
}

export function writeLastMigrationReport(home: string, report: HomeMigrationReport): void {
	const filePath = reportPathForHome(home);
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

export function dismissLastMigrationReport(home: string): void {
	rmSync(reportPathForHome(home), { force: true });
}

async function copyTreeSkippingCaches(
	sourceRoot: string,
	destRoot: string,
	totalBytes: number,
	onProgress?: (progress: MigrationProgressEvent) => void,
): Promise<{ copiedBytes: number; copiedFiles: number }> {
	let copiedBytes = 0;
	let copiedFiles = 0;
	let lastEmitAt = 0;

	const emit = (currentItem?: string, force = false): void => {
		if (!onProgress) return;
		const now = Date.now();
		if (!force && now - lastEmitAt < 120) return;
		lastEmitAt = now;
		onProgress({
			stage: "copying",
			copiedBytes,
			totalBytes,
			copiedFiles,
			currentItem,
		});
	};

	const walk = async (srcDir: string, dstDir: string, relPrefix: string): Promise<void> => {
		await mkdir(dstDir, { recursive: true });
		const entries = await readdir(srcDir, { withFileTypes: true });
		for (const entry of entries) {
			const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (shouldSkipMigrationRelPath(relPosix)) continue;
			const srcPath = join(srcDir, entry.name);
			const dstPath = join(dstDir, entry.name);

			if (entry.isSymbolicLink()) {
				await cp(srcPath, dstPath, { verbatimSymlinks: true, force: true });
				copiedFiles += 1;
				emit(relPosix);
			} else if (entry.isDirectory()) {
				await walk(srcPath, dstPath, relPosix);
			} else if (entry.isFile()) {
				await cp(srcPath, dstPath, { force: true, preserveTimestamps: true });
				const st = await stat(srcPath).catch(() => null);
				copiedBytes += st?.size ?? 0;
				copiedFiles += 1;
				emit(relPosix);
			}
		}
	};

	await walk(sourceRoot, destRoot, "");
	emit(undefined, true);
	return { copiedBytes, copiedFiles };
}

async function promoteStagingToTarget(stagingDir: string, targetDir: string): Promise<void> {
	await mkdir(targetDir, { recursive: true });
	const entries = await readdir(stagingDir, { withFileTypes: true });
	for (const entry of entries) {
		const src = join(stagingDir, entry.name);
		const dst = join(targetDir, entry.name);
		if (existsSync(dst)) {
			await rm(dst, { recursive: true, force: true });
		}
		await rename(src, dst);
	}
	await rm(stagingDir, { recursive: true, force: true });
}

/**
 * 执行冷迁移：
 * - 绝不自动删除 `plan.fromHome`；
 * - 切换指针成功后把旧目录登记到 `legacyCleanupItems`，由用户在「设置 → 存储」验收后按需清理；
 * - 切指针前任何失败都会自动清理 staging 与 pending 文件，保持原目录丝毫未动。
 */
export async function executeColdHomeMigration(
	plan: PendingHomeMigration,
	options: ExecuteColdMigrationOptions = {},
): Promise<HomeMigrationReport> {
	const nowIso = (options.now ?? (() => new Date().toISOString()))();
	const bootstrapOptions = options.bootstrapOptions;
	const stagingDir = join(plan.toHome, MIGRATION_STAGING_DIR);

	const previousPointer = readTengenBootstrapPointer(bootstrapOptions);
	const previousUpdateCacheDir = resolveUpdateCacheDir(plan.fromHome, bootstrapOptions);
	const previousUpdateStoreRoot =
		process.platform === "win32" ? resolveWindowsUpdateStoreRoot(plan.fromHome, bootstrapOptions) : undefined;

	try {
		if (plan.mode === "switch-existing") {
			options.onProgress?.({ stage: "committing", copiedBytes: 0, totalBytes: 0, copiedFiles: 0 });
			commitPointerAndRegisterLegacy({
				plan,
				previousPointer,
				previousUpdateCacheDir,
				previousUpdateStoreRoot,
				migratedLegacyUserDataDir: undefined,
				nowIso,
				bootstrapOptions,
			});
			const report: HomeMigrationReport = {
				status: "success",
				fromHome: plan.fromHome,
				toHome: plan.toHome,
				mode: plan.mode,
				completedAt: nowIso,
				copiedBytes: 0,
				copiedFiles: 0,
				pythonVenvWarnings: [],
				mcpConfigWarnings: [],
			};
			writeLastMigrationReport(plan.toHome, report);
			clearPendingHomeMigration(bootstrapOptions);
			return report;
		}

		// copy-and-switch
		options.onProgress?.({ stage: "preparing", copiedBytes: 0, totalBytes: 0, copiedFiles: 0 });
		const totalBytes = measureDirectoryBytesSync(plan.fromHome, { skipMigrationCaches: true });
		await rm(stagingDir, { recursive: true, force: true });
		await mkdir(stagingDir, { recursive: true });

		const { copiedBytes, copiedFiles } = await copyTreeSkippingCaches(
			plan.fromHome,
			stagingDir,
			totalBytes,
			options.onProgress,
		);

		// 若存在尚未迁入的旧系统 userData，同步迁入 staging/electron-user-data
		let migratedLegacyUserDataDir: string | undefined;
		if (
			plan.legacyUserDataDir &&
			existsSync(plan.legacyUserDataDir) &&
			!existsSync(join(stagingDir, "electron-user-data", LEGACY_USERDATA_MIGRATED_MARKER))
		) {
			const stagedUserData = join(stagingDir, "electron-user-data");
			await mkdir(stagedUserData, { recursive: true });
			for (const entry of readdirSync(plan.legacyUserDataDir, { withFileTypes: true })) {
				if (LEGACY_USERDATA_SKIP_ENTRIES.has(entry.name)) continue;
				const dst = join(stagedUserData, entry.name);
				if (existsSync(dst)) continue;
				await cp(join(plan.legacyUserDataDir, entry.name), dst, { recursive: true, force: false });
			}
			writeFileSync(
				join(stagedUserData, LEGACY_USERDATA_MIGRATED_MARKER),
				`${JSON.stringify({ schemaVersion: 1, migratedAt: nowIso, source: plan.legacyUserDataDir })}\n`,
				"utf8",
			);
			migratedLegacyUserDataDir = plan.legacyUserDataDir;
		}

		options.onProgress?.({ stage: "rewriting", copiedBytes, totalBytes, copiedFiles });
		const portableSummary = migratePortableDataInHome(stagingDir, plan.fromHome);

		// 基本完整性校验：若源目录有 desktop-config.json，目标必须存在且可解析
		if (existsSync(join(plan.fromHome, "desktop-config.json"))) {
			JSON.parse(readFileSync(join(stagingDir, "desktop-config.json"), "utf8"));
		}

		options.onProgress?.({ stage: "committing", copiedBytes, totalBytes, copiedFiles });
		await promoteStagingToTarget(stagingDir, plan.toHome);

		commitPointerAndRegisterLegacy({
			plan,
			previousPointer,
			previousUpdateCacheDir,
			previousUpdateStoreRoot,
			migratedLegacyUserDataDir,
			nowIso,
			bootstrapOptions,
		});

		const report: HomeMigrationReport = {
			status: "success",
			fromHome: plan.fromHome,
			toHome: plan.toHome,
			mode: plan.mode,
			completedAt: nowIso,
			copiedBytes,
			copiedFiles,
			pythonVenvWarnings: portableSummary.pythonVenvWarnings,
			mcpConfigWarnings: portableSummary.mcpConfigWarnings,
		};
		writeLastMigrationReport(plan.toHome, report);
		clearPendingHomeMigration(bootstrapOptions);
		return report;
	} catch (error) {
		// 切指针前失败：清理 staging 与 pending，原目录完全不受影响
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		clearPendingHomeMigration(bootstrapOptions);
		const report: HomeMigrationReport = {
			status: "failed",
			fromHome: plan.fromHome,
			toHome: plan.toHome,
			mode: plan.mode,
			completedAt: nowIso,
			copiedBytes: 0,
			copiedFiles: 0,
			error: error instanceof Error ? error.message : String(error),
			pythonVenvWarnings: [],
			mcpConfigWarnings: [],
		};
		try {
			writeLastMigrationReport(plan.fromHome, report);
		} catch {
			// 忽略写报告失败
		}
		return report;
	}
}

function commitPointerAndRegisterLegacy(input: {
	readonly plan: PendingHomeMigration;
	readonly previousPointer: ReturnType<typeof readTengenBootstrapPointer>;
	readonly previousUpdateCacheDir: string;
	readonly previousUpdateStoreRoot?: string;
	readonly migratedLegacyUserDataDir?: string;
	readonly nowIso: string;
	readonly bootstrapOptions?: BootstrapResolveOptions;
}): void {
	const { plan, previousPointer, previousUpdateCacheDir, previousUpdateStoreRoot, migratedLegacyUserDataDir, nowIso } =
		input;
	const followHome = plan.updateDirsFollowHome;
	const nextUpdateCacheDir = followHome ? join(plan.toHome, "updates", "cache") : previousPointer?.updateCacheDir;
	const nextUpdateStoreRoot = followHome ? join(plan.toHome, "updates", "store") : previousPointer?.updateStoreRoot;

	const existingItems = [...(previousPointer?.legacyCleanupItems ?? [])];
	const pushUnique = (record: Omit<LegacyCleanupRecord, "id">): void => {
		const targetKey = normalizePathForCompare(record.path);
		if (existingItems.some((item) => item.kind === record.kind && normalizePathForCompare(item.path) === targetKey)) {
			return;
		}
		existingItems.push({ id: randomUUID(), ...record });
	};

	// 旧 TENGEN_HOME 登记为可选清理，绝不自动删除
	if (existsSync(plan.fromHome) && !sameNormalizedPath(plan.fromHome, plan.toHome)) {
		pushUnique({ kind: "tengen-home", path: resolve(plan.fromHome), migratedAt: nowIso });
	}
	if (migratedLegacyUserDataDir && existsSync(migratedLegacyUserDataDir)) {
		pushUnique({
			kind: "legacy-user-data",
			path: resolve(migratedLegacyUserDataDir),
			migratedAt: nowIso,
			preserveBootstrapFiles: true,
		});
	}
	if (
		nextUpdateCacheDir &&
		existsSync(previousUpdateCacheDir) &&
		!sameNormalizedPath(previousUpdateCacheDir, nextUpdateCacheDir) &&
		!isSameOrNestedPath(plan.fromHome, previousUpdateCacheDir)
	) {
		pushUnique({ kind: "update-cache", path: resolve(previousUpdateCacheDir), migratedAt: nowIso });
	}
	if (
		previousUpdateStoreRoot &&
		nextUpdateStoreRoot &&
		existsSync(previousUpdateStoreRoot) &&
		!sameNormalizedPath(previousUpdateStoreRoot, nextUpdateStoreRoot) &&
		!isSameOrNestedPath(plan.fromHome, previousUpdateStoreRoot)
	) {
		pushUnique({ kind: "update-store", path: resolve(previousUpdateStoreRoot), migratedAt: nowIso });
	}

	writeTengenBootstrapPointer(
		{
			tengenHome: resolve(plan.toHome),
			updateDirsFollowHome: followHome,
			updateCacheDir: nextUpdateCacheDir,
			updateStoreRoot: nextUpdateStoreRoot,
			legacyCleanupItems: existingItems,
			updatedAt: nowIso,
		},
		input.bootstrapOptions,
	);
}

export interface StorageLocationOverviewDeps {
	readonly tengenHome: string;
	readonly userDataDir: string;
	readonly bootstrapOptions?: BootstrapResolveOptions;
}

export function getStorageLocationOverview(deps: StorageLocationOverviewDeps): StorageLocationOverview {
	const env = deps.bootstrapOptions?.env ?? process.env;
	const pointer = readTengenBootstrapPointer(deps.bootstrapOptions);
	const updateCacheDir = resolveUpdateCacheDir(deps.tengenHome, deps.bootstrapOptions);
	const updateStoreRoot =
		process.platform === "win32" ? resolveWindowsUpdateStoreRoot(deps.tengenHome, deps.bootstrapOptions) : undefined;
	const updateDirsFollowHome = pointer?.updateDirsFollowHome ?? Boolean(pointer?.tengenHome);

	const legacyCleanupItems: StorageLegacyCleanupItem[] = [];
	for (const record of pointer?.legacyCleanupItems ?? []) {
		if (!existsSync(record.path)) continue;
		const bytes = measureDirectoryBytesSync(record.path, {
			skipProtectedBootstrapFiles: record.preserveBootstrapFiles === true,
		});
		if (bytes === 0 && record.preserveBootstrapFiles) {
			// 旧 %APPDATA%\Tengen 仅剩引导文件时不再打扰用户
			continue;
		}
		legacyCleanupItems.push({
			id: record.id,
			kind: record.kind,
			path: record.path,
			bytes,
			migratedAt: record.migratedAt,
		});
	}

	return {
		tengenHome: deps.tengenHome,
		envOverride: getTengenHomeEnvOverride(env),
		userDataDir: deps.userDataDir,
		updateCacheDir,
		...(updateStoreRoot ? { updateStoreRoot } : {}),
		updateDirsFollowHome,
		legacyCleanupItems,
		lastMigrationReport: readLastMigrationReport(deps.tengenHome),
	};
}

export function updateCacheDirConfig(
	request: UpdateCacheDirConfigRequest,
	deps: {
		readonly tengenHome: string;
		readonly bootstrapOptions?: BootstrapResolveOptions;
	},
): void {
	const existing = readTengenBootstrapPointer(deps.bootstrapOptions);
	const previousCacheDir = resolveUpdateCacheDir(deps.tengenHome, deps.bootstrapOptions);
	const nextCacheDir = request.followHome
		? join(deps.tengenHome, "updates", "cache")
		: resolve(request.customDir?.trim() ?? "");

	if (!request.followHome) {
		if (!request.customDir?.trim() || !isAbsolute(request.customDir.trim()) || isDriveRootPath(nextCacheDir)) {
			throw new Error("Invalid update cache directory");
		}
	}

	const nextStoreRoot = request.followHome ? join(deps.tengenHome, "updates", "store") : existing?.updateStoreRoot;

	writeTengenBootstrapPointer(
		{
			tengenHome: existing?.tengenHome,
			updateDirsFollowHome: request.followHome,
			updateCacheDir: nextCacheDir,
			updateStoreRoot: nextStoreRoot,
			legacyCleanupItems: existing?.legacyCleanupItems,
		},
		deps.bootstrapOptions,
	);

	if (existsSync(previousCacheDir) && !sameNormalizedPath(previousCacheDir, nextCacheDir)) {
		appendLegacyCleanupRecord(
			{
				kind: "update-cache",
				path: previousCacheDir,
			},
			deps.bootstrapOptions,
		);
	}
}

export interface CleanLegacyItemContext {
	readonly activeHome: string;
	readonly activeUserDataDir: string;
	readonly activeUpdateCacheDir: string;
	readonly activeUpdateStoreRoot?: string;
	readonly installDir?: string;
	readonly bootstrapOptions?: BootstrapResolveOptions;
}

/**
 * 安全清理一条登记在 `home-pointer.json` 内的残留旧目录。
 * 强制执行 5 重护栏：仅认白名单 id、禁止与活跃目录/安装目录重叠、禁止磁盘根目录、
 * `preserveBootstrapFiles` 模式下只删子项并跳过引导文件、遇到文件锁返回真实错误不吞错。
 */
export async function cleanLegacyItemById(
	id: string,
	context: CleanLegacyItemContext,
): Promise<LegacyCleanupExecutionResult> {
	const pointer = readTengenBootstrapPointer(context.bootstrapOptions);
	const items = pointer?.legacyCleanupItems ?? [];
	const record = items.find((item) => item.id === id);
	if (!record) {
		return { ok: false, id, freedBytes: 0, error: "Legacy cleanup item not found" };
	}

	const targetPath = resolve(record.path);
	if (isDriveRootPath(targetPath)) {
		return { ok: false, id, freedBytes: 0, error: "Refusing to delete a drive root directory" };
	}

	const protectedActivePaths = [
		context.activeHome,
		context.activeUserDataDir,
		context.activeUpdateCacheDir,
		context.activeUpdateStoreRoot,
		context.installDir,
	].filter((candidate): candidate is string => Boolean(candidate));

	for (const activePath of protectedActivePaths) {
		if (pathsOverlap(targetPath, activePath)) {
			return {
				ok: false,
				id,
				freedBytes: 0,
				error: `Refusing to delete path overlapping active directory: ${activePath}`,
			};
		}
	}

	if (!existsSync(targetPath)) {
		removeLegacyCleanupRecord(id, context.bootstrapOptions);
		return { ok: true, id, freedBytes: 0 };
	}

	const beforeBytes = measureDirectoryBytesSync(targetPath, {
		skipProtectedBootstrapFiles: record.preserveBootstrapFiles === true,
	});

	const errors: string[] = [];
	if (record.preserveBootstrapFiles) {
		const entries = await readdir(targetPath, { withFileTypes: true });
		for (const entry of entries) {
			if (BOOTSTRAP_PROTECTED_FILES.has(entry.name)) continue;
			try {
				await rm(join(targetPath, entry.name), { recursive: true, force: true });
			} catch (error) {
				errors.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} else {
		try {
			await rm(targetPath, { recursive: true, force: true });
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}

	const afterBytes = existsSync(targetPath)
		? measureDirectoryBytesSync(targetPath, {
				skipProtectedBootstrapFiles: record.preserveBootstrapFiles === true,
			})
		: 0;
	const freedBytes = Math.max(0, beforeBytes - afterBytes);

	if (errors.length > 0) {
		return { ok: false, id, freedBytes, error: errors.join("; ") };
	}

	removeLegacyCleanupRecord(id, context.bootstrapOptions);
	return { ok: true, id, freedBytes };
}

export function dismissLegacyItemById(id: string, bootstrapOptions?: BootstrapResolveOptions): void {
	removeLegacyCleanupRecord(id, bootstrapOptions);
}

function removeLegacyCleanupRecord(id: string, bootstrapOptions?: BootstrapResolveOptions): void {
	const existing = readTengenBootstrapPointer(bootstrapOptions);
	if (!existing?.legacyCleanupItems?.length) return;
	const remaining = existing.legacyCleanupItems.filter((item) => item.id !== id);
	writeTengenBootstrapPointer(
		{
			tengenHome: existing.tengenHome,
			updateDirsFollowHome: existing.updateDirsFollowHome,
			updateCacheDir: existing.updateCacheDir,
			updateStoreRoot: existing.updateStoreRoot,
			legacyCleanupItems: remaining,
		},
		bootstrapOptions,
	);
}

/** 重新计算当前 `TENGEN_HOME` 供上层默认调用。 */
export function resolveCurrentHomePath(): string {
	return getTengenHomePath();
}
