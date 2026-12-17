import { closeSync, type Dirent, openSync, readFileSync, readSync, type Stats, statSync } from "node:fs";
import { type FileHandle, open, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
	HistoryEntry,
	ProjectInfo,
	RuntimeSessionCatalog,
	RuntimeSessionFileHistoryReader,
	SessionHistoryInfo,
} from "@tengen/runtime-core";
import { type ConversationDocument, projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import {
	type ConversationOwnershipManager,
	isConversationFileHeader,
	type ReadConversationFileHeader,
} from "@tengen/runtime-storage/conversation";
import {
	documentFromFile,
	encodeConversationSessionId,
	extendDocumentWithRecords,
	parseAppendedConversationRecords,
	parseConversationFile,
} from "./conversation-file-codec.js";
import { acquireConversationFileLock } from "./conversation-file-lock.js";
import { FileConversationOwnershipManager } from "./conversation-ownership-lease.js";
import { FileConversationRepository } from "./file-conversation-repository.js";
import { nodeErrorCode } from "./node-error-code.js";

import { recentConversationDocument } from "./parsed-conversation-file-cache.js";
import { readCachedSummary, type SessionSummaryCache } from "./session-summary-cache.js";

const CONVERSATION_FILE_SUFFIX = ".conversation.jsonl";
const CONVERSATION_HEADER_READ_BYTES = 64 * 1024;
const LAST_MESSAGE_PREVIEW_LENGTH = 120;

async function readCachedSessionHistoryInfo(
	sessionPath: string,
	fallbackCwd: string,
	options: FileConversationRuntimeSessionCatalogOptions,
): Promise<SessionHistoryInfo> {
	const path = resolve(sessionPath);
	return readCachedSummary(path, fallbackCwd, options.summaryCache, async (stats) => {
		const document = recentConversationDocument(path, stats);
		if (document && isCanonicalConversationPath(path, document.identity.sessionId)) {
			return projectSessionInfo(path, fallbackCwd, stats.mtimeMs, document);
		}
		if (options.readColdSummary && stats.size >= 256 * 1024) {
			let info: SessionHistoryInfo | undefined;
			try {
				info = await options.readColdSummary(path, fallbackCwd, stats.mtimeMs);
			} catch {
				// 仅在线程不可用时本地回退，文件自身校验失败不在主进程重复重放。
				return readSessionHistoryInfo(path, fallbackCwd, stats.mtimeMs);
			}
			if (!info) throw new Error("Invalid conversation summary");
			return info;
		}
		return readSessionHistoryInfo(path, fallbackCwd, stats.mtimeMs);
	});
}

export interface RuntimeConversationSessionRoot {
	readonly cwd: string;
	readonly sessionDir: string;
}

export interface FileConversationRuntimeSessionCatalogOptions {
	readonly summaryCache?: SessionSummaryCache;
	/** 文件格式不支持或校验失败返回 undefined；仅通道故障抛错以允许本地重试。 */
	readonly readColdSummary?: (
		path: string,
		cwd: string,
		fileModifiedAt: number,
	) => Promise<SessionHistoryInfo | undefined>;
	readonly roots?: readonly RuntimeConversationSessionRoot[];
	readonly ownershipManager?: ConversationOwnershipManager;
	readonly artifactCleaner?: ConversationSessionArtifactCleaner;
}

export interface ConversationSessionArtifactCleaner {
	deleteSessionArtifacts(sessionId: string): Promise<void>;
}

/** Native conversation 文件的离线目录与生命周期适配器。 */
export class FileConversationRuntimeSessionCatalog implements RuntimeSessionCatalog {
	private readonly roots: readonly RuntimeConversationSessionRoot[];
	private readonly ownershipManager: ConversationOwnershipManager;
	private readonly artifactCleaner: ConversationSessionArtifactCleaner | undefined;

	constructor(private readonly options: FileConversationRuntimeSessionCatalogOptions = {}) {
		this.roots = options.roots ?? [];
		this.ownershipManager = options.ownershipManager ?? new FileConversationOwnershipManager();
		this.artifactCleaner = options.artifactCleaner;
	}

	async ownsSession(sessionPath: string): Promise<boolean> {
		try {
			const header = await readConversationHeader(sessionPath);
			return header !== undefined && isCanonicalConversationPath(sessionPath, header.sessionId);
		} catch {
			return false;
		}
	}

	async listProjects(): Promise<ProjectInfo[]> {
		const sessionsByCwd = new Map<string, Set<string>>();
		for (const root of this.roots) {
			const sessions = await this.listRoot(root.cwd, root.sessionDir);
			let paths = sessionsByCwd.get(root.cwd);
			if (!paths) {
				paths = new Set<string>();
				sessionsByCwd.set(root.cwd, paths);
			}
			for (const session of sessions) paths.add(resolve(session.path));
		}
		return Array.from(sessionsByCwd, ([cwd, paths]) => ({ cwd, sessionCount: paths.size }))
			.filter(({ sessionCount }) => sessionCount > 0)
			.sort((left, right) => left.cwd.localeCompare(right.cwd));
	}

	async listSessions(cwd: string, sessionDir?: string): Promise<SessionHistoryInfo[]> {
		const roots = sessionDir
			? [{ cwd, sessionDir }]
			: this.roots.filter((root) => resolve(root.cwd) === resolve(cwd));
		const lists = await Promise.all(roots.map((root) => this.listRoot(root.cwd, root.sessionDir)));
		const sessions = new Map<string, SessionHistoryInfo>();
		for (const list of lists) {
			for (const session of list) sessions.set(resolve(session.path), session);
		}
		return Array.from(sessions.values()).sort((left, right) => right.modifiedAt - left.modifiedAt);
	}

	async renameSession(sessionPath: string, name: string): Promise<void> {
		const path = resolve(sessionPath);
		await requireConversationHeader(path);
		const lease = await this.ownershipManager.acquire(path);
		const repository = new FileConversationRepository({ rootDir: dirname(path) });
		try {
			const header = await requireConversationHeader(path);
			if (repository.resolveConversationPath(header.sessionId) !== path) {
				throw new Error(`Conversation path does not match its session id: ${path}`);
			}
			await repository.execute(header.sessionId, null, { type: "session.name.set", name });
		} finally {
			await repository.close();
			await lease.release();
		}
	}

	async deleteSessionArtifacts(sessionPath: string): Promise<void> {
		const path = resolve(sessionPath);
		await requireConversationHeader(path);
		const lease = await this.ownershipManager.acquire(path);
		let releaseFileLock: (() => Promise<void>) | undefined;
		try {
			const header = await requireConversationHeader(path);
			releaseFileLock = await acquireConversationFileLock(`${path}.lock`, header.sessionId);
			await this.artifactCleaner?.deleteSessionArtifacts(header.sessionId);
			await rm(join(dirname(path), `${encodeConversationSessionId(header.sessionId)}.snapshot.json`), {
				force: true,
			});
			await rm(path, { force: true });
		} finally {
			await releaseFileLock?.();
			await lease.release();
		}
	}

	private async listRoot(cwd: string, sessionDir: string): Promise<SessionHistoryInfo[]> {
		let entries: Dirent<string>[];
		try {
			entries = await readdir(sessionDir, { withFileTypes: true });
		} catch (error) {
			if (nodeErrorCode(error) === "ENOENT") return [];
			throw error;
		}
		const sessions = await Promise.all(
			entries
				.filter((entry) => entry.isFile() && entry.name.endsWith(CONVERSATION_FILE_SUFFIX))
				.map(async (entry) => {
					try {
						return await readCachedSessionHistoryInfo(join(sessionDir, entry.name), cwd, this.options);
					} catch {
						return undefined;
					}
				}),
		);
		return sessions.filter((session): session is SessionHistoryInfo => session !== undefined);
	}
}

interface FileHistoryCacheEntry {
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly header: ReadConversationFileHeader;
	readonly document: ConversationDocument;
	readonly nextEventSequence: number;
	readonly history: HistoryEntry[];
}

export interface FileConversationRuntimeSessionFileHistoryReaderOptions {
	/** 缓存几份会话的解析结果；一次性批量读取（如搜索）传 0。 */
	readonly cacheEntries?: number;
}

const DEFAULT_FILE_HISTORY_CACHE_ENTRIES = 4;

/**
 * Native conversation 文件到 Runtime 历史合同的同步只读投影。
 *
 * 只读查看器在被观察的会话每次写入后都会重读；长会话整份解析要上百毫秒，且压在 Electron 主进程上。
 * 会话文件只追加写，所以按路径缓存上次的文档投影：文件没变直接返回同一份历史（引用相等，调用方可据此跳过推送），
 * 只变长就只解析新增的整行；其他任何变化回退整份解析。
 */
export class FileConversationRuntimeSessionFileHistoryReader implements RuntimeSessionFileHistoryReader {
	private readonly cache = new Map<string, FileHistoryCacheEntry>();
	private readonly cacheEntries: number;

	constructor(options: FileConversationRuntimeSessionFileHistoryReaderOptions = {}) {
		this.cacheEntries = options.cacheEntries ?? DEFAULT_FILE_HISTORY_CACHE_ENTRIES;
	}

	canRead(sessionPath: string): boolean {
		try {
			const header = readConversationHeaderSync(sessionPath);
			return header !== undefined && isCanonicalConversationPath(sessionPath, header.sessionId);
		} catch {
			return false;
		}
	}

	read(sessionPath: string): { history: HistoryEntry[] } {
		return { history: this.readEntry(sessionPath).history };
	}

	/** 供宿主在同一版文档上投影额外状态；返回的文档和历史均与只读缓存共享。 */
	readWithDocument(sessionPath: string): { history: HistoryEntry[]; document: ConversationDocument } {
		const { history, document } = this.readEntry(sessionPath);
		return { history, document };
	}

	private readEntry(sessionPath: string): FileHistoryCacheEntry {
		const key = resolve(sessionPath);
		const cached = this.cache.get(key);
		if (cached) {
			const stats = statSync(key);
			if (stats.ino === cached.ino && stats.size === cached.size && stats.mtimeMs === cached.mtimeMs) {
				this.remember(key, cached);
				return cached;
			}
			if (stats.ino === cached.ino && stats.size > cached.size) {
				const extended = extendFileHistory(key, cached, stats);
				if (extended) {
					this.remember(key, extended);
					return extended;
				}
			}
			this.cache.delete(key);
		}
		return this.readWhole(key);
	}

	private readWhole(sessionPath: string): FileHistoryCacheEntry {
		const before = statSync(sessionPath);
		const text = readFileSync(sessionPath, "utf8");
		const header = parseConversationHeader(text);
		if (!header || !isCanonicalConversationPath(sessionPath, header.sessionId)) {
			throw new Error(`Unsupported native conversation file: ${sessionPath}`);
		}
		const file = parseConversationFile(text, header.sessionId);
		const document = documentFromFile(header.sessionId, file);
		const entry: FileHistoryCacheEntry = {
			ino: before.ino,
			size: before.size,
			mtimeMs: before.mtimeMs,
			header,
			document,
			nextEventSequence: (file.eventRecords.at(-1)?.sequence ?? 0) + 1,
			history: projectConversationDocumentHistory(document),
		};
		// 读的过程中文件被改写时，内容与身份对不上，不缓存。
		if (Buffer.byteLength(text, "utf8") === before.size) this.remember(sessionPath, entry);
		return entry;
	}

	private remember(sessionPath: string, entry: FileHistoryCacheEntry): void {
		this.cache.delete(sessionPath);
		if (this.cacheEntries <= 0) return;
		this.cache.set(sessionPath, entry);
		while (this.cache.size > this.cacheEntries) {
			this.cache.delete(this.cache.keys().next().value as string);
		}
	}
}

/** 只解析缓存之后新增的整行；读到半行时保留缓存等下次写入，无法增量时返回 undefined。 */
function extendFileHistory(
	sessionPath: string,
	cached: FileHistoryCacheEntry,
	stats: Stats,
): FileHistoryCacheEntry | undefined {
	const appended = Buffer.alloc(stats.size - cached.size);
	const descriptor = openSync(sessionPath, "r");
	let bytesRead: number;
	try {
		bytesRead = readSync(descriptor, appended, 0, appended.length, cached.size);
	} finally {
		closeSync(descriptor);
	}
	const lastNewline = appended.lastIndexOf(0x0a, bytesRead - 1);
	if (lastNewline < 0) return cached;
	const complete = appended.subarray(0, lastNewline + 1);
	try {
		const parsed = parseAppendedConversationRecords(
			complete.toString("utf8"),
			cached.header.sessionId,
			cached.header,
			cached.nextEventSequence,
		);
		if (!parsed) return undefined;
		const document = extendDocumentWithRecords(cached.header.sessionId, cached.document, parsed.records);
		return {
			...cached,
			size: cached.size + complete.length,
			// 只并入了一部分新增字节时，让下次的身份比较必然不等，从新的偏移继续读。
			mtimeMs: complete.length === appended.length ? stats.mtimeMs : Number.NaN,
			document,
			nextEventSequence: parsed.nextEventSequence,
			history: projectConversationDocumentHistory(document),
		};
	} catch {
		return undefined;
	}
}

export async function readSessionHistoryInfo(
	sessionPath: string,
	fallbackCwd: string,
	fileModifiedAt: number,
): Promise<SessionHistoryInfo> {
	const text = await readFile(sessionPath, "utf8");
	const header = parseConversationHeader(text);
	if (!header || !isCanonicalConversationPath(sessionPath, header.sessionId)) {
		throw new Error(`Unsupported native conversation file: ${sessionPath}`);
	}
	const document = documentFromFile(header.sessionId, parseConversationFile(text, header.sessionId));
	return projectSessionInfo(sessionPath, fallbackCwd, fileModifiedAt, document);
}

function projectSessionInfo(
	sessionPath: string,
	fallbackCwd: string,
	fileModifiedAt: number,
	document: ConversationDocument,
): SessionHistoryInfo {
	const history = projectConversationDocumentHistory(document);
	// 只规范化首条用户文本和末条非空文本；排序仍按活动分支上全部有效消息的最大时间。
	let firstMessage: string | undefined;
	let lastMessagePreview: string | undefined;
	let lastMessageActivityAt: number | undefined;
	for (const entry of history) {
		if (entry.type !== "message" || entry.message.role === "toolResult") continue;
		const { role, timestamp, content } = entry.message;
		if (role === "user") firstMessage ??= extractMessageText(content);
		if (Number.isFinite(timestamp) && timestamp > 0)
			lastMessageActivityAt = Math.max(lastMessageActivityAt ?? 0, timestamp);
	}
	for (let i = history.length - 1; i >= 0; i--) {
		const entry = history[i];
		if (entry.type !== "message" || entry.message.role === "toolResult") continue;
		lastMessagePreview = extractMessageText(entry.message.content)?.slice(0, LAST_MESSAGE_PREVIEW_LENGTH);
		if (lastMessagePreview) break;
	}
	return {
		id: document.identity.sessionId,
		path: resolve(sessionPath),
		agentId: document.identity.agentId,
		cwd: document.identity.cwd ?? fallbackCwd,
		name: document.name,
		firstMessage: firstMessage ?? "(no messages)",
		modifiedAt: lastMessageActivityAt ?? fileModifiedAt,
		createdAt: document.identity.createdAt,
		lastMessagePreview,
		parentSessionPath: document.identity.parentSessionPath,
		parentEntryId: document.identity.parentEntryId,
	};
}

function extractMessageText(content: unknown): string | undefined {
	if (typeof content === "string") return normalizeMessageText(content);
	if (!Array.isArray(content)) return undefined;
	const text = content
		.flatMap((part) =>
			typeof part === "object" && part !== null && "text" in part && typeof part.text === "string"
				? [part.text]
				: [],
		)
		.join("\n");
	return normalizeMessageText(text);
}

function normalizeMessageText(text: string): string | undefined {
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized || undefined;
}

async function requireConversationHeader(sessionPath: string): Promise<ReadConversationFileHeader> {
	const header = await readConversationHeader(sessionPath);
	if (!header || !isCanonicalConversationPath(sessionPath, header.sessionId)) {
		throw new Error(`Unsupported native conversation file: ${sessionPath}`);
	}
	return header;
}

async function readConversationHeader(sessionPath: string): Promise<ReadConversationFileHeader | undefined> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(sessionPath, "r");
		const buffer = Buffer.alloc(CONVERSATION_HEADER_READ_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return parseConversationHeader(firstCompleteLine(buffer, bytesRead));
	} finally {
		await handle?.close();
	}
}

function readConversationHeaderSync(sessionPath: string): ReadConversationFileHeader | undefined {
	const descriptor = openSync(sessionPath, "r");
	try {
		const buffer = Buffer.alloc(CONVERSATION_HEADER_READ_BYTES);
		return parseConversationHeader(firstCompleteLine(buffer, readSync(descriptor, buffer, 0, buffer.length, 0)));
	} finally {
		closeSync(descriptor);
	}
}

function parseConversationHeader(text: string | undefined): ReadConversationFileHeader | undefined {
	const firstLine = text?.split(/\r?\n/, 1)[0];
	if (!firstLine) return undefined;
	try {
		const value: unknown = JSON.parse(firstLine);
		return isConversationFileHeader(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function firstCompleteLine(buffer: Buffer, bytesRead: number): string | undefined {
	const text = buffer.toString("utf8", 0, bytesRead);
	const newline = text.indexOf("\n");
	if (newline === -1 && bytesRead === buffer.length) return undefined;
	return (newline === -1 ? text : text.slice(0, newline)).replace(/\r$/, "") || undefined;
}

function isCanonicalConversationPath(sessionPath: string, sessionId: string): boolean {
	return (
		resolve(sessionPath) ===
		resolve(dirname(sessionPath), `${encodeConversationSessionId(sessionId)}${CONVERSATION_FILE_SUFFIX}`)
	);
}
