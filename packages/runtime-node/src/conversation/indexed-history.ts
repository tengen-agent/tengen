import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { HistoryEntry } from "@tengen/runtime-core";
import { isConversationFileHeader } from "@tengen/runtime-storage/conversation";
import {
	documentFromFile,
	parseAppendedConversationRecords,
	parseConversationFile,
} from "./conversation-file-codec.js";
import { resolveSessionIdFromPath } from "./conversation-file-path.js";
import {
	digest,
	historyCachePath,
	type Manifest,
	readManifest,
	touchHistoryCache,
	updateHistoryCache,
} from "./indexed-history-cache.js";
import {
	deferredToolEntry,
	type IndexedHistoryRecord,
	type IndexNode,
	IndexProjection,
	type Locator,
	nodeSchema,
} from "./indexed-history-model.js";

export type { IndexedHistoryRecord } from "./indexed-history-model.js";

export interface IndexedHistory {
	readonly snapshotId: string;
	readonly journalVersion: number;
	readonly documentRevision: number;
	readonly activeLeafId: string | null;
	readonly sessionId: string;
	readonly count: number;
	readonly sizes: readonly number[];
	readonly records: readonly IndexedHistoryRecord[];
	/** deferToolText 只用于展示；allowAppendedSuffix 仅在原生追加写入期间按此快照的旧边界翻页。 */
	read(
		start: number,
		endExclusive: number,
		options?: { deferToolText?: boolean; allowAppendedSuffix?: boolean },
	): Promise<HistoryEntry[]>;
}

const BLOCK_BYTES = 256 * 1024;
const SAMPLE_BYTES = 4096;
const SEGMENT_ENTRIES = 512;
const segmentSchema = Type.Array(nodeSchema, { maxItems: SEGMENT_ENTRIES });

function identity(info: BigIntStats) {
	return {
		fileId: digest(`${info.dev}:${info.ino}:${info.birthtimeNs}`),
		lastWrite: digest(`${info.mtimeNs}:${info.ctimeNs}`),
		size: Number(info.size),
	};
}
function snapshotOf(info: BigIntStats): string {
	return digest(JSON.stringify(identity(info)));
}

async function readBytes(file: FileHandle, offset: number, length: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	for (let cursor = 0; cursor < length; ) {
		const { bytesRead } = await file.read(buffer, cursor, length - cursor, offset + cursor);
		if (!bytesRead) throw new Error("Conversation changed during indexed read");
		cursor += bytesRead;
	}
	return buffer;
}
async function sample(file: FileHandle, size: number) {
	const length = Math.min(size, SAMPLE_BYTES);
	return digest(await readBytes(file, size - length, length));
}

async function publish(path: string, text: string) {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, text, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function loadCache(dir: string, source: FileHandle, info: BigIntStats, headerDigest: string) {
	try {
		const manifest = await readManifest(dir);
		if (!manifest) return;
		const current = identity(info);
		if (
			manifest.fileId !== current.fileId ||
			manifest.headerDigest !== headerDigest ||
			manifest.size > current.size ||
			(manifest.size === current.size && manifest.lastWrite !== current.lastWrite) ||
			(await sample(source, manifest.size)) !== manifest.tailDigest
		)
			return;
		const nodes: IndexNode[] = [];
		const ids = new Set<string>();
		let end = 0;
		for (const key of manifest.segments) {
			const path = join(dir, `${key}.idx`);
			if (!(await lstat(path)).isFile()) return;
			const block = await readFile(path);
			if (digest(block) !== key) return;
			const rows: unknown = JSON.parse(block.toString("utf8"));
			if (!Value.Check(segmentSchema, rows)) return;
			for (const row of rows) {
				if (!row.size || row.offset < end || row.offset + row.size > manifest.size || ids.has(row.id)) return;
				ids.add(row.id);
				end = row.offset + row.size;
				nodes.push(row);
			}
		}
		// 缓存不可信。先检查父链及环，避免把坏数据送入只接受已校验文档的投影函数。
		const pending = new Map(nodes.map((row) => [row.id, row.parentId]));
		if (manifest.activeLeafId && !ids.has(manifest.activeLeafId)) return;
		for (const node of nodes) {
			let id: string | null = node.id;
			const seen = new Set<string>();
			while (id && pending.has(id)) {
				seen.add(id);
				const parent: string | null = pending.get(id) ?? null;
				pending.delete(id);
				if (parent && (seen.has(parent) || !ids.has(parent))) return;
				id = parent;
			}
		}
		return { manifest, nodes };
	} catch {
		// 被清理、旧格式或损坏均为缓存未命中；源文件的校验错误在重建时单独处理。
		return undefined;
	}
}

async function saveCache(
	dir: string,
	tailDigest: string,
	info: BigIntStats,
	headerDigest: string,
	model: IndexProjection,
	previous?: Manifest,
) {
	// 扫描新增记录期间，原索引可能被其他进程淘汰或替换。持锁复核后才允许复用旧段。
	if (previous && (await readManifest(dir))?.lastWrite !== previous.lastWrite) previous = undefined;
	// 兼容已验证前缀的追加只可能改动最后一段，不重新序列化之前的历史元数据。
	const segments = previous?.segments.slice(0, -1) ?? [];
	for (let i = segments.length * SEGMENT_ENTRIES; i < model.nodes.length; i += SEGMENT_ENTRIES) {
		const text = JSON.stringify(model.nodes.slice(i, i + SEGMENT_ENTRIES));
		const key = digest(text);
		if (previous?.segments[segments.length] !== key) await publish(join(dir, `${key}.idx`), text);
		segments.push(key);
	}
	const body: Manifest = {
		version: 3,
		...identity(info),
		headerDigest,
		tailDigest,
		...model.version,
		segments,
	};
	await publish(join(dir, "manifest.json"), JSON.stringify({ body, checksum: digest(JSON.stringify(body)) }));
}

/** 一次只持有一个缓冲块和可能跨块的当前记录，定位统一按字节（含 CRLF）计算。 */
async function* lines(source: FileHandle, start: number, size: number) {
	let offset = start;
	const parts: Buffer[] = [];
	for (let cursor = start; cursor < size; ) {
		const block = await readBytes(source, cursor, Math.min(BLOCK_BYTES, size - cursor));
		cursor += block.length;
		let from = 0;
		for (let end = block.indexOf(10); end !== -1; end = block.indexOf(10, from)) {
			parts.push(block.subarray(from, end + 1));
			const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
			parts.length = 0;
			yield { bytes, offset };
			offset += bytes.length;
			from = end + 1;
		}
		if (from < block.length) parts.push(block.subarray(from));
	}
}

/** 原生序列化器生成的 Seed 可通过逐字段重编码核对精确位置，非规范化 JSON 回退原读取器。 */
function locateSeed(
	bytes: Buffer,
	offset: number,
	seed: object & { entries: readonly unknown[] },
): Locator[] | undefined {
	let cursor = 1;
	for (const [key, value] of Object.entries(seed)) {
		cursor += Buffer.byteLength(JSON.stringify(key)) + 1;
		if (key === "entries") break;
		cursor += Buffer.byteLength(JSON.stringify(value)) + 1;
	}
	if (bytes[cursor++] !== 91) return;
	const result: Locator[] = [];
	for (const entry of seed.entries) {
		const expected = Buffer.from(JSON.stringify(entry));
		if (!bytes.subarray(cursor, cursor + expected.length).equals(expected)) return;
		result.push({ offset: offset + cursor, size: expected.length, digest: digest(expected) });
		cursor += expected.length + 1;
	}
	return result;
}

async function build(
	source: FileHandle,
	headerBytes: Buffer,
	model: IndexProjection,
	start: number,
	size: number,
): Promise<boolean> {
	const { sessionId } = model.header;
	for await (const { bytes, offset } of lines(source, start, size)) {
		const parsed = parseAppendedConversationRecords(
			bytes.toString("utf8"),
			sessionId,
			model.header,
			model.version.journalVersion + 1,
		);
		if (!parsed) {
			if (offset !== headerBytes.length) return false;
			const file = parseConversationFile(headerBytes.toString("utf8") + bytes.toString("utf8"), sessionId);
			const seed = file.seed ?? file.importSeed ?? file.continuationSeed;
			if (!seed) return false;
			const locators = locateSeed(bytes, offset, seed);
			if (!locators) return false;
			model.seed(documentFromFile(sessionId, file), locators);
			continue;
		}
		if (!model.append(parsed.records[0], { offset, size: bytes.length, digest: digest(bytes) })) return false;
	}
	return true;
}

type FileIdentity = ReturnType<typeof identity>;

function assertMonotonic(previous: FileIdentity, current: FileIdentity): void {
	if (
		previous.fileId !== current.fileId ||
		!Number.isSafeInteger(current.size) ||
		current.size < previous.size ||
		(current.size === previous.size && current.lastWrite !== previous.lastWrite)
	) {
		throw new Error("Stale conversation history snapshot");
	}
}

/** 追加仅扩展文件，不扩大快照。核对旧边界和当前行终止符；正文仍在读取时逐条核对 SHA-256。 */
async function checkAppend(
	path: string,
	file: FileHandle,
	previous: FileIdentity,
	prefix: { size: number; head: string; tail: string },
): Promise<FileIdentity> {
	const handle = identity(await file.stat({ bigint: true }));
	assertMonotonic(previous, handle);
	const current = identity(await stat(path, { bigint: true }));
	assertMonotonic(handle, current);
	if (current.size === prefix.size) return current;
	const length = Math.min(prefix.size, SAMPLE_BYTES);
	const head = digest(await readBytes(file, 0, length));
	const tail = length === prefix.size ? head : await sample(file, prefix.size);
	if (head !== prefix.head || tail !== prefix.tail || (await readBytes(file, current.size - 1, 1))[0] !== 10) {
		throw new Error("Stale conversation history snapshot");
	}
	const latest = identity(await stat(path, { bigint: true }));
	assertMonotonic(current, latest);
	if (latest.size > current.size && (await readBytes(file, latest.size - 1, 1))[0] !== 10) {
		throw new Error("Stale conversation history snapshot");
	}
	return latest;
}

async function assertCurrent(path: string, file: FileHandle, id: string): Promise<void> {
	if (snapshotOf(await file.stat({ bigint: true })) !== id || snapshotOf(await stat(path, { bigint: true })) !== id)
		throw new Error("Stale conversation history snapshot");
}

/** 只读原生历史。旧格式、不可安全索引的操作或未完整落盘的文件必须走原有完整读取路径。 */
export async function openIndexedHistory(path: string, cacheDir: string): Promise<IndexedHistory | undefined> {
	const sessionId = resolveSessionIdFromPath(dirname(path), path);
	if (!sessionId) return;
	const source = await open(path, "r");
	try {
		const info = await source.stat({ bigint: true });
		const size = Number(info.size);
		if (
			!info.isFile() ||
			!Number.isSafeInteger(size) ||
			size === 0 ||
			(await readBytes(source, size - 1, 1))[0] !== 10
		)
			return;
		const head = await readBytes(source, 0, Math.min(size, SAMPLE_BYTES));
		const headerBytes = head.subarray(0, head.indexOf(10) + 1);
		if (!headerBytes.length) return;
		const header: unknown = JSON.parse(headerBytes.toString("utf8"));
		if (!isConversationFileHeader(header) || header.schemaVersion !== 2 || header.sessionId !== sessionId) return;
		const snapshotId = snapshotOf(info);
		const dir = historyCachePath(path, cacheDir);
		const headerDigest = digest(headerBytes);
		const cached = await loadCache(dir, source, info, headerDigest);
		const prefix = {
			size,
			head: digest(head),
			tail: cached?.manifest.size === size ? cached.manifest.tailDigest : await sample(source, size),
		};
		let observed = identity(info);
		const model = new IndexProjection(header);
		if (cached) model.restore(cached.nodes, cached.manifest);
		if (cached?.manifest.size !== size) {
			if (!(await build(source, headerBytes, model, cached?.manifest.size ?? headerBytes.length, size))) return;
			await assertCurrent(path, source, snapshotId);
			await updateHistoryCache(dir, async () => {
				await assertCurrent(path, source, snapshotId);
				await saveCache(dir, prefix.tail, info, headerDigest, model, cached?.manifest);
			});
		} else {
			await touchHistoryCache(dir);
		}
		await assertCurrent(path, source, snapshotId);
		const positions = model.positions();
		const records = positions.map((p) => p.node.result[p.index]);
		return {
			sessionId,
			snapshotId,
			...model.version,
			count: positions.length,
			sizes: positions.map((p) => p.node.size),
			records,
			async read(start, endExclusive, options) {
				if (
					!Number.isSafeInteger(start) ||
					!Number.isSafeInteger(endExclusive) ||
					start < 0 ||
					start > endExclusive ||
					endExclusive > positions.length
				)
					throw new RangeError("Invalid indexed history range");
				const file = await open(path, "r");
				try {
					const allowAppend = options?.allowAppendedSuffix === true;
					const before = allowAppend ? await checkAppend(path, file, observed, prefix) : undefined;
					if (!before) await assertCurrent(path, file, snapshotId);
					const results: HistoryEntry[] = [];
					const defer = options?.deferToolText === true;
					for (let i = start; i < endExclusive; ) {
						if (defer && records[i].deferredText) {
							results.push(deferredToolEntry(positions[i++]));
							continue;
						}
						// 同一页中连续排列的记录只发起一次 I/O，不跨过未请求的历史内容。
						const { offset, size } = positions[i].node;
						let length = size;
						let next = i + 1;
						while (next < endExclusive && !(defer && records[next].deferredText)) {
							const node = positions[next].node;
							if (node.offset !== offset + length || length + node.size > BLOCK_BYTES) break;
							length += node.size;
							next++;
						}
						const block = await readBytes(file, offset, length);
						for (; i < next; i++) {
							const position = positions[i];
							const from = position.node.offset - offset;
							const bytes = block.subarray(from, from + position.node.size);
							if (digest(bytes) !== position.node.digest) throw new Error("Indexed history digest mismatch");
							results.push(model.decode(position, bytes));
						}
					}
					await touchHistoryCache(dir);
					if (before) {
						const after = await checkAppend(path, file, before, prefix);
						// 并行翻页完成顺序不固定；已见过的较长后缀不能被较早的读覆盖。
						if (after.size > observed.size) observed = after;
					} else await assertCurrent(path, file, snapshotId);
					return results;
				} finally {
					await file.close();
				}
			},
		};
	} finally {
		await source.close();
	}
}
