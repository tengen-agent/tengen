import type { Usage } from "@tengen/ai/protocol";
import type { HistoryEntry, HistoryWindowVersion, TurnFileChangesRecord } from "@tengen/runtime-core";

export function conversationAssistantMessageId(turnId: string, segment: number): string {
	return `assistant:${turnId}:${segment}`;
}

/** 展示目录只含定位与统计字段，正文从 Worker 按不可变页号取回。 */
export interface HistoryRowDescriptor {
	readonly kind: "user" | "agent";
	readonly id: string;
	readonly entryId: string;
	readonly turnId: string;
	readonly text?: string;
	readonly model?: { provider: string; id: string };
	readonly usages?: Usage[];
	readonly timestamp?: number;
	readonly toolNames?: readonly string[];
	readonly turnFileChanges?: TurnFileChangesRecord;
	readonly height: number;
}

export interface HistoryPageDescriptor {
	readonly startIndex: number;
	readonly rows: readonly HistoryRowDescriptor[];
	readonly bytes: number;
}

export interface HistoryWindowPage {
	readonly page: number;
	readonly deferredTools?: readonly string[];
	readonly history: HistoryEntry[];
}

export interface HistoryWindowOpen {
	readonly handleId: string;
	readonly version: HistoryWindowVersion;
	readonly pages: readonly HistoryPageDescriptor[];
	readonly tail: HistoryWindowPage;
}

/** 压缩仅用于主进程转发超大目录，正文仍独立按页传输。 */
export type HistoryWindowWire =
	| HistoryWindowOpen
	| (Omit<HistoryWindowOpen, "pages"> & {
			readonly pageCount: number;
			readonly packedPages: Uint8Array<ArrayBuffer>;
	  });

export async function unpackHistoryWindow(wire: HistoryWindowWire): Promise<HistoryWindowOpen> {
	if (!("packedPages" in wire)) return wire;
	const { packedPages, pageCount, ...header } = wire;
	const stream = new Blob([packedPages]).stream().pipeThrough(new DecompressionStream("gzip"));
	const pages: unknown = await new Response(stream).json();
	if (
		!Array.isArray(pages) ||
		pages.length !== pageCount ||
		pages.some((page) => !page || !Array.isArray(page.rows))
	) {
		throw new Error("Invalid history directory");
	}
	return { ...header, pages };
}
