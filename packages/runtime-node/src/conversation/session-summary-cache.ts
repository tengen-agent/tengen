import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { SessionHistoryInfo } from "@tengen/runtime-core";
import { resolveSessionIdFromPath } from "./conversation-file-path.js";

export interface SessionSummaryCache {
	read(path: string, cwd: string): Promise<unknown>;
	write(path: string, cwd: string, value: unknown): Promise<void>;
}

// 只存展示信息。文件路径由目录枚举提供，访问能力始终在目录返回后重新解析。
const optionalString = Type.Optional(Type.String());
const summarySchema = Type.Object(
	{
		version: Type.Literal(1),
		ino: Type.Number(),
		size: Type.Number(),
		mtimeMs: Type.Number(),
		ctimeMs: Type.Number(),
		fallbackCwd: Type.String(),
		info: Type.Object(
			{
				id: Type.String(),
				path: Type.String(),
				cwd: Type.String(),
				agentId: optionalString,
				name: optionalString,
				firstMessage: Type.String(),
				lastMessagePreview: optionalString,
				modifiedAt: Type.Number(),
				createdAt: Type.Number(),
				parentSessionPath: optionalString,
				parentEntryId: optionalString,
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);

interface CachedSummary {
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly info: SessionHistoryInfo;
}

const memory = new Map<string, CachedSummary>();
const pending = new Map<string, Promise<SessionHistoryInfo>>();
function createReadLane(slots: number) {
	const waiters: Array<() => void> = [];
	return {
		async acquire() {
			if (slots > 0) slots--;
			else await new Promise<void>((resolve) => waiters.push(resolve));
		},
		release() {
			const next = waiters.shift();
			if (next) next();
			else slots++;
		},
	};
}

// 大文件在解析时可能同时驻留文本、原始对象和投影；只允许一份，不阻塞普通会话。
const largeFiles = createReadLane(1);
const ordinaryFiles = createReadLane(3);

function remember(key: string, item: CachedSummary): void {
	memory.delete(key);
	memory.set(key, item);
	if (memory.size > 20_000) {
		const oldest = memory.keys().next().value;
		if (oldest !== undefined) memory.delete(oldest);
	}
}

function matches(item: CachedSummary, stats: Stats): boolean {
	return item.ino === stats.ino && item.size === stats.size && item.mtimeMs === stats.mtimeMs;
}

async function loadSummary(
	key: string,
	path: string,
	cwd: string,
	stats: Stats,
	cache: SessionSummaryCache | undefined,
	build: (stats: Stats) => Promise<SessionHistoryInfo>,
): Promise<SessionHistoryInfo> {
	// 平铺模式会同时列出多个目录，限制的是整个进程内的冷读，而非单个项目的并发数。
	const lane = stats.size >= 16 * 1024 * 1024 ? largeFiles : ordinaryFiles;
	await lane.acquire();
	try {
		const { ino, size, mtimeMs, ctimeMs } = stats;
		if (cache) {
			// 缓存不可用不影响会话可见性；格式或文件身份不符时按源文件重建。
			const saved = await cache.read(path, cwd).catch(() => undefined);
			if (
				Value.Check(summarySchema, saved) &&
				matches(saved, stats) &&
				saved.ctimeMs === ctimeMs &&
				saved.fallbackCwd === cwd &&
				saved.info.path === path &&
				saved.info.id === resolveSessionIdFromPath(dirname(path), path)
			) {
				remember(key, saved);
				return saved.info;
			}
		}
		const info = await build(stats);
		const snapshot = { version: 1, ino, size, mtimeMs, ctimeMs, fallbackCwd: cwd, info };
		const after = await stat(path);
		if (matches(snapshot, after) && after.ctimeMs === ctimeMs) {
			remember(key, snapshot);
			// 缓存写入失败不应丢掉已经校验过的摘要；下次冷启动可重建。
			if (cache) await cache.write(path, cwd, snapshot).catch(() => undefined);
		}
		return info;
	} finally {
		lane.release();
	}
}

export async function readCachedSummary(
	sessionPath: string,
	cwd: string,
	cache: SessionSummaryCache | undefined,
	build: (stats: Stats) => Promise<SessionHistoryInfo>,
): Promise<SessionHistoryInfo> {
	const path = resolve(sessionPath);
	const key = `${path}\0${cwd}`;
	const stats = await stat(path);
	const cached = memory.get(key);
	if (cached && matches(cached, stats)) {
		remember(key, cached);
		return { ...cached.info };
	}
	const version = `${key}\0${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	let read = pending.get(version);
	if (!read) {
		read = loadSummary(key, path, cwd, stats, cache, build).finally(() => pending.delete(version));
		pending.set(version, read);
	}
	return { ...(await read) };
}
