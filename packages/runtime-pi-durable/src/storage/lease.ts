import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";

const FORMAT = "tengen.pi-durable/1";
const SCHEMA = 3;

// 装配回滚没有可供宿主重试的会话句柄。只保留关闭未确认的原租约，直到同族重试或进程退出。
const pendingRollbacks = new Map<string, () => Promise<void>>();

async function ensureDirectory(directory: string, create: boolean): Promise<void> {
	try {
		if ((await realpath(directory)) !== directory) throw new Error("Durable directory alias rejected");
	} catch (error) {
		if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(directory) === directory)
			throw error;
		await ensureDirectory(dirname(directory), true);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await ensureDirectory(directory, false);
	}
}

async function fileIdentity(path: string): Promise<string> {
	const info = await lstat(path, { bigint: true });
	if (!info.isFile() || info.nlink !== 1n) throw new Error("Durable file alias rejected");
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function copyDatabase(source: string, target: string): Promise<void> {
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		try {
			await fileIdentity(source + suffix);
		} catch (error) {
			if (suffix && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		await copyFile(source + suffix, target + suffix);
	}
}

// 只在静止副本上读取版本。即使 readOnly，SQLite 也可能在相邻目录建立 WAL/SHM。
async function isolated<T>(directory: string, path: string, read: (db: DatabaseSync, target: string) => Promise<T>) {
	const scratch = await mkdtemp(join(directory, ".offline-"));
	try {
		const copy = join(scratch, "source.sqlite");
		await copyDatabase(path, copy);
		const db = new DatabaseSync(copy, { readOnly: true });
		try {
			// 1.10.0 的官方打开入口会自动迁移旧版，不能用于判定版本。
			const schema = db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get();
			if (schema?.version !== SCHEMA) throw new Error("Unsupported Durable SQLite schema");
			return await read(db, join(scratch, "backup.sqlite"));
		} finally {
			db.close();
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/** 只负责 Host 排他。调用方在根提交后发布，在 Harness 和存储都已关闭后交还租约。 */
export async function acquireFamily(directory: string, sessionId: string, sessionPath?: string) {
	if (!directory.trim() || !sessionId.trim() || CURRENT_SQLITE_SCHEMA_VERSION !== SCHEMA) {
		throw new Error("Invalid Durable storage identity or version");
	}
	const root = resolve(directory);
	const key = createHash("sha256").update(JSON.stringify(sessionId)).digest("hex");
	const family = join(root, `${key}.pi`);
	const path = join(family, "session.sqlite");
	const marker = join(family, "format.json");
	const lock = join(family, "writer.lock");
	const fresh = sessionPath === undefined;
	if (!fresh && sessionPath !== path) throw new Error("Unowned Durable session path");
	const rollback = pendingRollbacks.get(path);
	if (rollback) await rollback();
	await ensureDirectory(root, fresh);
	if (fresh) {
		// 目录本身是独占预留。创建或首次提交中断时保留现场，不接管未发布的半成品。
		await mkdir(family, { mode: 0o700 });
		await writeFile(lock, "", { flag: "wx", mode: 0o600 });
		await writeFile(path, "", { flag: "wx", mode: 0o600 });
	} else {
		await ensureDirectory(family, false);
		await fileIdentity(marker);
	}
	const manifest = async () =>
		JSON.stringify({
			format: FORMAT,
			schema: SCHEMA,
			key,
			database: await fileIdentity(path),
			lock: await fileIdentity(lock),
		});
	const expected = await manifest();
	if (!fresh && (await readFile(marker, "utf8")) !== expected)
		throw new Error("Unsupported or unowned Durable format");

	// 空控制文件不存会话数据，不删除、不靠超时抢占；进程强退时由操作系统释放 SQLite 锁。
	const control = new DatabaseSync(lock, { timeout: 0 });
	try {
		// BEGIN IMMEDIATE 在零字节文件旁也会创建 journal；这里只需要文件锁，永不提交内容。
		control.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
	} catch (error) {
		control.close();
		if (error instanceof Error && "errcode" in error && error.errcode === 5) {
			throw new Error("Durable family already has a writer", { cause: error });
		}
		throw error;
	}
	try {
		if (!fresh) await isolated(root, path, async () => undefined);
	} catch (error) {
		control.close();
		throw error;
	}

	let releasing: Promise<void> | undefined;
	let active: Promise<unknown> | undefined;
	async function use<T>(operation: () => Promise<T>): Promise<T> {
		if (releasing || active) throw new Error("Durable lease released or in use");
		try {
			const result = operation();
			active = result;
			return await result;
		} finally {
			active = undefined;
		}
	}
	return {
		path,
		publish: () =>
			use(async () => {
				if (!fresh || (await manifest()) !== expected || !(await lstat(path)).size) {
					throw new Error("Cannot publish Durable family");
				}
				await writeFile(marker, expected, { flag: "wx", mode: 0o600, flush: true });
			}),
		offline: <T>(read: (copyPath: string) => Promise<T>) =>
			use(async () => {
				if (fresh || (await manifest()) !== expected) throw new Error("Expected an existing Durable family");
				return isolated(root, path, async (db, target) => {
					await backup(db, target);
					return read(target);
				});
			}),
		retainRollback(dispose: () => Promise<void>) {
			pendingRollbacks.set(path, dispose);
		},
		release() {
			releasing ??= Promise.allSettled([active]).then(() => {
				control.close();
				pendingRollbacks.delete(path);
			});
			return releasing;
		},
	};
}
