import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import type { HistoryEntry, RuntimeSessionFileHistoryReader } from "@tengen/runtime-core";
import { FileConversationRuntimeSessionFileHistoryReader } from "@tengen/runtime-node/conversation";

export interface HistoryReadRequest {
	readonly requestId: number;
	readonly path: string;
	readonly previousRevision?: string;
}

export type HistoryReadResponse = { readonly requestId: number } & (
	| { readonly revision: string; readonly history?: HistoryEntry[] }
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
		let reader: RuntimeSessionFileHistoryReader = native;
		if (!native.canRead(path)) {
			historical ??= (await import("@tengen/runtime-desktop")).createDesktopHistoricalSessionFormat()
				.sessionFileHistoryReader;
			if (!historical.canRead(path)) throw new Error(`No runtime session history reader supports ${path}`);
			reader = historical;
		}
		const { history } = reader.read(path);
		let revision = revisions.get(history);
		if (!revision) {
			revision = randomUUID();
			revisions.set(history, revision);
		}
		return previousRevision === revision ? { requestId, revision } : { requestId, revision, history };
	} catch (error) {
		return { requestId, error: error instanceof Error ? error.message : String(error) };
	}
}

if (parentPort) {
	const port = parentPort;
	port.on("message", async (request: HistoryReadRequest) => port.postMessage(await readViewerHistory(request)));
}
