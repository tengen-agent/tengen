import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import type { TodoItem } from "@tengen/coding-agent/session-extensions";
import type {
	ConversationDocument,
	HistoryEntry,
	RuntimeSessionFileHistoryReader,
	SessionHistoryInfo,
} from "@tengen/runtime-core";
import {
	FileConversationRuntimeSessionFileHistoryReader,
	readSessionHistoryInfo,
} from "@tengen/runtime-node/conversation";

import type { HistoryWindowOpen, HistoryWindowPage, HistoryWindowWire } from "../shared/history-window.js";
import { type HistoryPages, openHistoryPages } from "./conversations/indexed-window.js";

export type HistoryWindowQuery =
	| { kind: "summary"; path: string; fallbackCwd: string; fileModifiedAt: number }
	| { kind: "open"; path: string; cacheDir: string }
	| { kind: "page"; handleId: string; page: number }
	| { kind: "detail"; handleId: string; toolCallId: string }
	| { kind: "close"; handleId: string };

export interface HistoryReadRequest {
	readonly requestId: number;
	readonly path: string;
	readonly previousRevision?: string;
	readonly preview?: boolean;
}

export type HistoryReadResponse = { readonly requestId: number } & (
	| {
			readonly revision: string;
			readonly history?: HistoryEntry[];
			readonly summary?: SessionHistoryInfo;
			readonly summaryReadFailed?: true;
			readonly todoItems?: readonly TodoItem[];
			readonly todoReadFailed?: true;
			readonly window?: HistoryWindowWire;
			readonly page?: HistoryWindowPage;
			readonly text?: string;
	  }
	| { readonly error: string }
);

// 新格式无需装载整个旧版宿主依赖图；只在原生头和文件身份不匹配时加载兼容读取器。
const native = new FileConversationRuntimeSessionFileHistoryReader();
let historical: RuntimeSessionFileHistoryReader | undefined;
// 追加半行或重复通知时，原生读取器复用相同数组。结构化克隆不保留身份，必须在线程内判断。
const revisions = new WeakMap<HistoryEntry[], string>();

export async function readViewerHistory({
	requestId,
	path,
	previousRevision,
}: HistoryReadRequest): Promise<HistoryReadResponse> {
	try {
		let document: ConversationDocument | undefined;
		let history: HistoryEntry[];
		if (native.canRead(path)) {
			({ history, document } = native.readWithDocument(path));
		} else {
			historical ??= (await import("@tengen/runtime-desktop")).createDesktopHistoricalSessionFormat()
				.sessionFileHistoryReader;
			if (!historical.canRead(path)) throw new Error(`No runtime session history reader supports ${path}`);
			history = historical.read(path).history;
		}
		let revision = revisions.get(history);
		if (!revision) {
			revision = randomUUID();
			revisions.set(history, revision);
		}
		if (previousRevision === revision) return { requestId, revision };
		const snapshot = { requestId, revision, history };
		// 仅用记录类型判断是否懒加载产品模块；活动分支选择和快照校验由 Todo 领域负责。
		if (document?.entries.some((entry) => entry.type === "custom" && entry.customType === "todo_snapshot")) {
			try {
				const { readConversationTodoItems } = await import("@tengen/coding-agent/session-extensions");
				const todoItems = readConversationTodoItems(document);
				if (todoItems.length) return { ...snapshot, todoItems };
			} catch {
				// 错误可能含私有条目 ID 或内容，只将诊断标记发送给主进程。
				return { ...snapshot, todoReadFailed: true };
			}
		}
		return snapshot;
	} catch (error) {
		return { requestId, error: error instanceof Error ? error.message : String(error) };
	}
}

export function packHistoryWindow(opened: HistoryWindowOpen): HistoryWindowWire {
	const { pages, ...header } = opened;
	const json = JSON.stringify(pages);
	if (Buffer.byteLength(json) < 512 * 1024) return opened;
	return { ...header, pageCount: pages.length, packedPages: Uint8Array.from(gzipSync(json, { level: 1 })) };
}

if (parentPort) {
	const port = parentPort;
	const windows = new Map<string, HistoryPages>();
	let generation = 0;
	let unpaged: { path: string; read: () => Promise<HistoryEntry[]> } | undefined;
	const readHistory = async (request: HistoryReadRequest): Promise<HistoryReadResponse> => {
		if (request.preview && unpaged?.path === request.path) {
			const candidate = unpaged;
			unpaged = undefined;
			try {
				return { requestId: request.requestId, revision: randomUUID(), history: await candidate.read() };
			} catch {
				// 预览前发生追加、替换或索引损坏时，重新读取当前完整快照。
			}
		}
		return readViewerHistory(request);
	};
	const query = async (requestId: number, input: HistoryWindowQuery): Promise<HistoryReadResponse> => {
		try {
			if (input.kind === "summary") {
				try {
					const summary = await readSessionHistoryInfo(input.path, input.fallbackCwd, input.fileModifiedAt);
					return { requestId, revision: "", summary };
				} catch {
					// 文件缺失或内容损坏不属于传输失败，主线程无需再解析一次。
					return { requestId, revision: "", summaryReadFailed: true };
				}
			}
			if (input.kind === "open") {
				const token = ++generation;
				unpaged = undefined;
				const pages = await openHistoryPages(input.path, input.cacheDir, (read) => {
					if (token === generation) unpaged = { path: input.path, read };
				});
				if (!pages || token !== generation) return { requestId, revision: "" };
				const { handleId } = pages.initial;
				// 新旧快照交接期间允许并存；关闭消息即使迟到也只能释放自己的句柄。
				windows.set(handleId, pages);
				if (windows.size > 2) windows.delete(windows.keys().next().value as string);
				return { requestId, revision: handleId, window: packHistoryWindow(pages.initial) };
			}
			const handle = windows.get(input.handleId);
			if (input.kind === "close") {
				windows.delete(input.handleId);
				return { requestId, revision: input.handleId };
			}
			if (!handle) throw new Error("History window expired");
			if (input.kind === "detail")
				return { requestId, revision: input.handleId, text: await handle.readToolText(input.toolCallId) };
			return { requestId, revision: input.handleId, page: await handle.read(input.page) };
		} catch (error) {
			return { requestId, error: error instanceof Error ? error.message : String(error) };
		}
	};
	port.on("message", async (request: HistoryReadRequest | (HistoryWindowQuery & { requestId: number })) => {
		const response = "kind" in request ? await query(request.requestId, request) : await readHistory(request);
		port.postMessage(response);
	});
}
