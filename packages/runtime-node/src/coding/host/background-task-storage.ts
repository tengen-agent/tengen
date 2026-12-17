import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type NodeSessionArtifactStore, resolveSessionArtifactDirectory } from "../../host/result-artifact-storage.js";
import type { BackgroundCommandOutput, BackgroundCommandTaskStore } from "../shared/background-command-host.js";
import type {
	BackgroundCommandKind,
	BackgroundCommandSnapshot,
	BackgroundCommandStatus,
	BackgroundCommandStopReason,
} from "../shared/background-command-service.js";
import { openNodeFileBackgroundCommandOutput } from "./background-command-output.js";

const RECORD_VERSION = 1;
const RECORD_SUFFIX = ".json";
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const STATUSES: ReadonlySet<BackgroundCommandStatus> = new Set(["running", "completed", "failed", "killed"]);
const STOP_REASONS: ReadonlySet<BackgroundCommandStopReason> = new Set(["caller", "agent", "dispose"]);
const KINDS: ReadonlySet<BackgroundCommandKind> = new Set(["command", "detached-process"]);

export interface NodeBackgroundTaskStorageOptions {
	/** 所有会话共用的根目录，例如 `<agentDir>/background-tasks`；每个会话占一个子目录。 */
	readonly root: string;
}

/** 后台任务持久存储：按会话分目录，删除会话时由会话产物清理器一并删除。 */
export interface NodeBackgroundTaskStorage extends NodeSessionArtifactStore {
	/** 初始记录固定在 sessionId；支持续接的宿主在启动新任务时用 bindCurrent 固定当时的会话。 */
	forSession(sessionId: string, readSessionId?: () => string): BackgroundCommandTaskStore;
	sessionDirectory(sessionId: string): string;
}

export function createNodeBackgroundTaskStorage(options: NodeBackgroundTaskStorageOptions): NodeBackgroundTaskStorage {
	const sessionDirectory = (sessionId: string) => resolveSessionArtifactDirectory(options.root, sessionId);
	return {
		forSession(sessionId, readSessionId) {
			const initial = createSessionTaskStore(sessionDirectory(sessionId));
			if (!readSessionId) return initial;
			return { ...initial, bindCurrent: () => createSessionTaskStore(sessionDirectory(readSessionId())) };
		},
		sessionDirectory,
		deleteSessionArtifacts: (sessionId) => rm(sessionDirectory(sessionId), { recursive: true, force: true }),
	};
}

/**
 * 一个会话目录下的任务存储：`<taskId>.log` 是原始输出，`<taskId>.json` 是最近一次快照。
 *
 * 每个任务单独一个记录文件，写入不需要读出整份索引再写回；记录先写临时文件再改名，
 * 进程中途退出也不会留下半截 JSON。
 */
function createSessionTaskStore(directory: string): BackgroundCommandTaskStore {
	const logPath = (taskId: string) => join(directory, `${requireTaskId(taskId)}.log`);
	const recordPath = (taskId: string) => join(directory, `${requireTaskId(taskId)}${RECORD_SUFFIX}`);
	return {
		createOutput: (taskId) => openNodeFileBackgroundCommandOutput(logPath(taskId), "create"),
		adoptOutput: (taskId, temporary) => moveOutput(temporary, logPath(taskId)),
		openOutput: (path) => openNodeFileBackgroundCommandOutput(path, "append"),
		readOutput: (path, offset) => readFileSync(path).subarray(offset).toString("utf-8"),
		list: () => readRecords(directory),
		save(snapshot) {
			const path = recordPath(snapshot.id);
			mkdirSync(directory, { recursive: true });
			const temporaryPath = `${path}.${process.pid}.tmp`;
			writeFileSync(temporaryPath, `${JSON.stringify({ version: RECORD_VERSION, task: snapshot }, null, 2)}\n`);
			renameSync(temporaryPath, path);
		},
	};
}

/**
 * 关闭临时日志后复制到持久目录（临时目录可能在另一块盘上，不能直接改名）。
 * 复制失败时继续写原来的临时文件：任务照常运行，只是这份输出不会跨重启保留。
 */
function moveOutput(temporary: BackgroundCommandOutput, target: string): BackgroundCommandOutput {
	temporary.close();
	try {
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(temporary.path, target);
	} catch (error) {
		console.warn(`Failed to move background command output to ${target}; keeping ${temporary.path}.`, error);
		return openNodeFileBackgroundCommandOutput(temporary.path, "append");
	}
	try {
		rmSync(temporary.path, { force: true });
	} catch (error) {
		console.warn(`Failed to remove temporary background command output ${temporary.path}.`, error);
	}
	return openNodeFileBackgroundCommandOutput(target, "append");
}

function readRecords(directory: string): BackgroundCommandSnapshot[] {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
	const snapshots: BackgroundCommandSnapshot[] = [];
	for (const name of names) {
		if (!name.endsWith(RECORD_SUFFIX)) continue;
		const path = join(directory, name);
		const snapshot = parseRecord(path, name.slice(0, -RECORD_SUFFIX.length));
		if (snapshot) snapshots.push(snapshot);
		else console.warn(`Ignoring unreadable background task record ${path}.`);
	}
	return snapshots.sort((left, right) => left.id.localeCompare(right.id, "en", { numeric: true }));
}

function parseRecord(path: string, expectedId: string): BackgroundCommandSnapshot | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed.version !== RECORD_VERSION || !isSnapshot(parsed.task)) return undefined;
	return parsed.task.id === expectedId ? parsed.task : undefined;
}

function isSnapshot(value: unknown): value is BackgroundCommandSnapshot {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		TASK_ID_PATTERN.test(value.id) &&
		typeof value.command === "string" &&
		typeof value.cwd === "string" &&
		typeof value.status === "string" &&
		STATUSES.has(value.status as BackgroundCommandStatus) &&
		typeof value.outputFile === "string" &&
		isOptionalNumber(value.exitCode) &&
		typeof value.startedAt === "number" &&
		isOptionalNumber(value.endedAt) &&
		isOptionalString(value.toolCallId) &&
		typeof value.tail === "string" &&
		(value.endedBy === undefined ||
			(typeof value.endedBy === "string" && STOP_REASONS.has(value.endedBy as BackgroundCommandStopReason))) &&
		(value.kind === undefined ||
			(typeof value.kind === "string" && KINDS.has(value.kind as BackgroundCommandKind))) &&
		(value.processGroupId === undefined || Number.isInteger(value.processGroupId)) &&
		isOptionalString(value.detachedTaskId)
	);
}

function requireTaskId(taskId: string): string {
	if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`Invalid background task id: ${JSON.stringify(taskId)}`);
	return taskId;
}

function isOptionalNumber(value: unknown): boolean {
	return value === undefined || typeof value === "number";
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isMissingFileError(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}
