import { describe, expect, it } from "vitest";
import {
	type ConversationDocumentCustomMessageEntry,
	createSeededConversationDocument,
	projectConversationDocumentHistory,
	selectConversationDocumentModelMessages,
} from "../../src/conversation/index.js";

const timestamp = "2026-12-01T00:00:00.000Z";
const timing = { toolCallId: "call-1", toolName: "edit", startedAt: 100, durationMs: 0, phases: [] };
const result = {
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "edit",
	isError: true,
	content: [],
	timestamp: 100,
};

function historyWithTiming(details: unknown) {
	const timingEntry: ConversationDocumentCustomMessageEntry = {
		type: "custom_message",
		id: "timing-1",
		parentId: "result-1",
		timestamp,
		customType: "tengen.tool_timing",
		modelVisible: false,
		display: false,
		content: "",
		details,
	};
	const document = createSeededConversationDocument(
		{ sessionId: "session", createdAt: 0 },
		[{ type: "message", id: "result-1", parentId: null, timestamp, message: result }, timingEntry],
		timingEntry.id,
	);
	return projectConversationDocumentHistory(document);
}

describe("工具计时历史", () => {
	it("保留失败工具的零耗时；只有生成起点时不补造结束时间", () => {
		expect(historyWithTiming({ ...timing, generationStartedAt: 0 }).at(-1)).toEqual({
			type: "tool_timing",
			timestamp,
			...timing,
			generationStartedAt: 0,
		});
	});

	it("生成区间无效时仍保留可信的执行耗时", () => {
		expect(historyWithTiming({ ...timing, generationStartedAt: 8, generationEndedAt: 5 }).at(-1)).toEqual({
			type: "tool_timing",
			timestamp,
			...timing,
		});
	});

	it.each([
		{ toolCallId: "wrong-call" },
		{ toolName: "wrong-tool" },
		{ durationMs: -1 },
		{ startedAt: Number.NaN },
		{ phases: [{ label: "outside", atMs: 1 }] },
		{ phases: [{ label: 0, atMs: 0 }] },
	])("忽略错配或损坏的元数据，不暴露为普通标记：%j", (invalid) => {
		expect(historyWithTiming({ ...timing, ...invalid })).toMatchObject([{ type: "message", message: result }]);
	});

	it("兼容旧会话原生 tool_timing 条目且不投递给模型", () => {
		const document = createSeededConversationDocument(
			{ sessionId: "old", createdAt: 0 },
			[{ type: "tool_timing", id: "timing", parentId: null, timestamp, ...timing }],
			"timing",
		);
		expect(projectConversationDocumentHistory(document)).toEqual([{ type: "tool_timing", timestamp, ...timing }]);
		expect(selectConversationDocumentModelMessages(document)).toEqual([]);
	});
});
