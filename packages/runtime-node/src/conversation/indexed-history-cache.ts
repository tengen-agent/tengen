import { createHash } from "node:crypto";
import { lstat, lutimes, mkdir, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { acquireConversationFileLock } from "./conversation-file-lock.js";
import { nodeErrorCode } from "./node-error-code.js";

const CACHE_BUDGET = 512 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const SEGMENT = /^([a-f0-9]{64})\.idx$/;
const STAGING = /^(?:manifest\.json|[a-f0-9]{64}\.idx)\.[a-f0-9-]{36}\.tmp$/;
const digestSchema = Type.String({ pattern: HASH.source });
const natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const manifestSchema = Type.Object(
	{
		version: Type.Literal(3),
		fileId: digestSchema,
		lastWrite: digestSchema,
		size: natural,
		headerDigest: digestSchema,
		tailDigest: digestSchema,
		journalVersion: natural,
		documentRevision: natural,
		activeLeafId: Type.Union([Type.Null(), Type.String()]),
		segments: Type.Array(digestSchema),
	},
	{ additionalProperties: false },
);
export type Manifest = Static<typeof manifestSchema>;

export function digest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function historyCachePath(path: string, cacheDir: string): string {
	return join(resolve(cacheDir), digest(resolve(path)));
}

async function inspect(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (nodeErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

export async function readManifest(dir: string): Promise<Manifest | undefined> {
	if (!(await inspect(dirname(dir)))?.isDirectory() || !(await inspect(dir))?.isDirectory()) return;
	return parseManifest(dir);
}

async function parseManifest(dir: string): Promise<Manifest | undefined> {
	const path = join(dir, "manifest.json");
	if (!(await inspect(path))?.isFile()) return undefined;
	try {
		const envelope: unknown = JSON.parse(await readFile(path, "utf8"));
		if (
			envelope &&
			typeof envelope === "object" &&
			"body" in envelope &&
			"checksum" in envelope &&
			Value.Check(manifestSchema, envelope.body) &&
			envelope.checksum === digest(JSON.stringify(envelope.body))
		) {
			return envelope.body;
		}
	} catch (error) {
		// 损坏或已被淘汰的清单不可复用；不能把权限或 I/O 错误当作无引用段。
		if (!(error instanceof SyntaxError) && nodeErrorCode(error) !== "ENOENT") throw error;
	}
}

/** 只更新目录时间，不重写清单。已打开快照可在索引被淘汰后继续读原文件。 */
export async function touchHistoryCache(dir: string): Promise<void> {
	try {
		if (!(await inspect(dirname(dir)))?.isDirectory() || !(await inspect(dir))?.isDirectory()) return;
		const now = new Date();
		await lutimes(dir, now, now);
	} catch (error) {
		// 只读缓存或并发清理不应阻塞已完成的历史读取。
		if (!["ENOENT", "EPERM", "EACCES", "EROFS", "ENOSYS"].includes(nodeErrorCode(error) ?? "")) throw error;
	}
}

/** 仅处理本模块生成的文件，绝不以清单字段拼接删除路径，也不递归删除目录。 */
async function sweepDirectory(dir: string, keep?: ReadonlySet<string>, used?: Date): Promise<number> {
	let bytes = 0;
	let removed = false;
	for (const file of await readdir(dir, { withFileTypes: true })) {
		if (!file.isFile()) continue;
		const segment = SEGMENT.exec(file.name);
		const manifest = file.name === "manifest.json";
		if (!manifest && !segment && !STAGING.test(file.name)) continue;
		const path = join(dir, file.name);
		if (keep && (manifest || (segment && keep.has(segment[1])))) {
			bytes += (await inspect(path))?.size ?? 0;
		} else {
			await rm(path, { force: true });
			removed = true;
		}
	}
	if (!keep) {
		try {
			await rmdir(dir);
		} catch (error) {
			// 混入非索引文件时保留目录及这些文件。
			if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(nodeErrorCode(error) ?? "")) throw error;
		}
	} else if (removed && used) {
		// 回收孤儿本身不表示访问，避免旧目录在下一轮被误认为热点。
		await lutimes(dir, used, used);
	}
	return bytes;
}

async function collectSession(dir: string) {
	const info = await inspect(dir);
	if (!info?.isDirectory()) return;
	const manifest = await parseManifest(dir);
	const bytes = await sweepDirectory(dir, manifest && new Set(manifest.segments), info.mtime);
	return { dir, used: info.mtimeMs, bytes };
}

/** 仅在发布时执行，调用方持有缓存写锁；预算统计只包含受管清单和段。 */
export async function pruneHistoryCache(cacheDir: string, budget = CACHE_BUDGET): Promise<void> {
	if (!(await inspect(cacheDir))?.isDirectory()) return;
	const candidates: Array<{ dir: string; used: number; bytes: number }> = [];
	let total = 0;
	const dirs = (await readdir(cacheDir, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && HASH.test(entry.name))
		.map((entry) => join(cacheDir, entry.name));
	// 大量小会话不应串行占用发布锁，也不能无上限同时打开文件。
	const batchSize = 16;
	for (let offset = 0; offset < dirs.length; offset += batchSize) {
		const batch = await Promise.allSettled(dirs.slice(offset, offset + batchSize).map(collectSession));
		for (const result of batch) {
			if (result.status === "rejected") throw result.reason;
			if (!result.value?.bytes) continue;
			total += result.value.bytes;
			candidates.push(result.value);
		}
	}
	for (const candidate of candidates.sort((a, b) => a.used - b.used)) {
		if (total <= budget) break;
		if ((await inspect(candidate.dir))?.isDirectory()) await sweepDirectory(candidate.dir);
		total -= candidate.bytes;
	}
}

/** 仅串行化缓存目录变更，不占用会话文件锁，不影响只读翻页。 */
async function withHistoryCacheLock(root: string, work: () => Promise<void>): Promise<void> {
	if (!(await inspect(root))?.isDirectory()) return;
	const release = await acquireConversationFileLock(join(root, ".index.lock"), "history-index");
	try {
		await work();
	} finally {
		await release();
	}
}

export async function updateHistoryCache(dir: string, publish: () => Promise<void>): Promise<void> {
	const root = dirname(dir);
	await mkdir(root, { recursive: true, mode: 0o700 });
	await withHistoryCacheLock(root, async () => {
		await mkdir(dir, { recursive: true, mode: 0o700 });
		if (!(await inspect(dir))?.isDirectory()) return;
		await publish();
		await pruneHistoryCache(root);
	});
}

/** 仅移除该会话路径对应的派生缓存；原会话文件可以已经不存在。 */
export async function removeIndexedHistory(path: string, cacheDir: string): Promise<void> {
	const dir = historyCachePath(path, cacheDir);
	await withHistoryCacheLock(dirname(dir), async () => {
		if ((await inspect(dir))?.isDirectory()) await sweepDirectory(dir);
	});
}
