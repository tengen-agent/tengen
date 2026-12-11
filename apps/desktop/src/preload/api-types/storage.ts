import type {
	HomeMigrationPreflight,
	HomeMigrationStartRequest,
	LegacyCleanupExecutionResult,
	StorageCleanFailure,
	StorageCleanResult,
	StorageLocationOverview,
	StorageScan,
	UpdateCacheDirConfigRequest,
} from "../../shared/storage.js";

export type {
	HomeMigrationPreflight,
	HomeMigrationReport,
	HomeMigrationStartRequest,
	LegacyCleanupExecutionResult,
	StorageCandidate,
	StorageCleanResult,
	StorageLegacyCleanupItem,
	StorageLocationOverview,
	StorageNode,
	StorageScan,
	UpdateCacheDirConfigRequest,
} from "../../shared/storage.js";

export interface DesktopStorageApi {
	/** 完整扫描 Tengen 数据目录，通常需要数秒到十几秒。 */
	scan(): Promise<StorageScan>;
	/** 最近一次仍然有效的扫描；没有时为 null。 */
	getLastScan(): Promise<StorageScan | null>;
	/** 设置页清理：主进程只接受无需判断即可清理的条目。 */
	clean(ids: string[]): Promise<StorageCleanResult>;
	/** 把扫描列出的整个对话目录或项目移到系统废纸篓；成功返回 null，否则返回没有删除的原因。 */
	trashOwner(path: string): Promise<StorageCleanFailure | null>;
	/** 当前数据目录、更新缓存目录、待清理旧目录与上次迁移报告。 */
	getLocationOverview(): Promise<StorageLocationOverview>;
	/** 迁移目标路径预检（空间、权限、防嵌套、已有数据检测）。 */
	preflightMigration(targetPath: string): Promise<HomeMigrationPreflight>;
	/** 写入冷迁移计划并重启进入迁移流程（不删除原目录）。 */
	startMigration(request: HomeMigrationStartRequest): Promise<void>;
	/** 配置更新下载缓存目录（跟随数据目录或自定义）。 */
	setUpdateCacheDir(request: UpdateCacheDirConfigRequest): Promise<StorageLocationOverview>;
	/** 按白名单 ID 安全清理迁移残留旧目录。 */
	cleanLegacyItem(id: string): Promise<LegacyCleanupExecutionResult>;
	/** 忽略某条残留旧目录提示（保留磁盘文件）。 */
	dismissLegacyItem(id: string): Promise<void>;
	/** 关闭最近一次迁移结果提示。 */
	dismissMigrationReport(): Promise<void>;
}
