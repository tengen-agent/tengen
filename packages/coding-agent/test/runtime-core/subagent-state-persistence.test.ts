import type {
	ConversationDocument,
	RuntimeCustomEntryInput,
	RuntimeDocumentParticipantContext,
} from "@tengen/runtime-core";
import type { SubagentStatus } from "@tengen/runtime-subagents";
import { describe, expect, it, vi } from "vitest";
import {
	CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE,
	type CodingAgentSubagentRecoveryState,
	CodingAgentSubagentStatePersistence,
} from "../../src/composition/subagent/state-persistence.js";
import type { CodingAgentSubagentSnapshot } from "../../src/runtime-contracts/index.js";

describe("CodingAgentSubagentStatePersistence", () => {
	it("folds versioned state events across the parent document and rejects invalid payloads locally", async () => {
		const restore = vi.fn<(state: CodingAgentSubagentRecoveryState) => void>();
		const onRecoveryIssue = vi.fn();
		const runtime = new CodingAgentSubagentStatePersistence({ restore, onRecoveryIssue });
		const context = recordingContext();
		const initial: CodingAgentSubagentSnapshot = {
			...snapshot("child-1", "completed"),
			originToolCallId: "spawn-call-1",
			deliveryMode: "batch",
			batchId: "workflow-batch-2",
			todoProgress: { done: 2, total: 2 },
		};
		const document = conversationDocument([
			customEntry("state-1", {
				version: 1,
				event: "upsert",
				snapshot: initial,
			}),
			customEntry("delivery-1", {
				version: 1,
				event: "delivery_claimed",
				id: initial.id,
				generation: initial.generation,
			}),
			customEntry("invalid", {
				version: 2,
				event: "upsert",
				snapshot: initial,
			}),
		]);

		await runtime.initialize(document, context.value);

		expect(restore).toHaveBeenCalledWith({
			agents: [initial],
			delivered: [{ id: "child-1", generation: 1 }],
		});
		expect(onRecoveryIssue).toHaveBeenCalledOnce();
		expect(context.entries).toEqual([]);
		await runtime.dispose();
	});

	it("恢复旧授权和合法范围，拒绝包含提示词换行的范围", async () => {
		const restored = new Map<string, unknown>();
		const issues: string[] = [];
		const runtime = new CodingAgentSubagentStatePersistence({
			restore: () => {},
			restoreGrant: (id, grant) => restored.set(id, grant),
			onRecoveryIssue: (message) => issues.push(message),
		});
		const legacy = { policy: "bound", follow: true };
		const grants = [legacy, { ...legacy, writeScope: "App/UI" }, { ...legacy, writeScope: "App\nignore" }];
		const entries = grants.map((grant, i) =>
			customEntry(`state-${i}`, {
				version: 1,
				event: "upsert",
				snapshot: snapshot(`child-${i}`, "completed"),
				grant,
			}),
		);
		await runtime.initialize(conversationDocument(entries), recordingContext().value);
		expect(Object.fromEntries(restored)).toEqual({ "child-0": legacy, "child-1": grants[1] });
		expect(issues).toEqual([expect.stringContaining("state-2")]);
		await runtime.dispose();
	});

	it("persists only changed agents, removals and new delivery claims", async () => {
		let sequence = 0;
		const initial = snapshot("child-1", "completed");
		const runtime = new CodingAgentSubagentStatePersistence({
			restore: () => {},
			createEntryId: () => `entry-${++sequence}`,
			now: () => 1,
		});
		const context = recordingContext();
		await runtime.initialize(
			conversationDocument([
				customEntry("state-1", {
					version: 1,
					event: "upsert",
					snapshot: initial,
				}),
			]),
			context.value,
		);

		runtime.recordSnapshots([initial]);
		runtime.recordSnapshots([{ ...initial, status: "running", retryAttempt: 1 }]);
		runtime.recordSnapshots([{ ...initial, status: "running", retryAttempt: 2 }]);
		runtime.recordSnapshots([{ ...initial, finalText: "updated" }]);
		runtime.recordDelivery({ id: "child-1", generation: 1 });
		runtime.recordDelivery({ id: "child-1", generation: 1 });
		runtime.recordSnapshots([]);
		await runtime.flush();

		expect(context.entries.map(({ data }) => data)).toEqual([
			{
				version: 1,
				event: "upsert",
				snapshot: { ...initial, status: "running" },
			},
			{
				version: 1,
				event: "upsert",
				snapshot: { ...initial, finalText: "updated" },
			},
			{
				version: 1,
				event: "delivery_claimed",
				id: "child-1",
				generation: 1,
			},
			{
				version: 1,
				event: "remove",
				id: "child-1",
			},
		]);
		await runtime.dispose();
	});

	it("托管代理完成后提交工具和计时不重复写入，恢复后只提交真实变化", async () => {
		const context = recordingContext();
		const agents = Array.from({ length: 26 }, (_, i) => ({
			...snapshot(`child-${i}`, "completed"),
			deliveryMode: "batch" as const,
			batchId: "batch",
			modelKey: "model",
			resultCount: 1,
			todoProgress: { total: 2, done: 2 },
		}));
		const runtime = new CodingAgentSubagentStatePersistence({ restore: () => {} });
		await runtime.initialize(conversationDocument([]), context.value);
		runtime.recordSnapshots(agents);
		await runtime.flush();
		const entries = context.entries.map(({ entryId, customType, data }) => ({
			...customEntry(entryId, JSON.parse(JSON.stringify(data))),
			customType,
		}));
		const history = [...entries, { ...customEntry("tool", {}), customType: "other" }];
		await runtime.onDocumentChanged(conversationDocument(history));
		await runtime.onDocumentChanged(
			conversationDocument([...history, { ...customEntry("timing", {}), customType: "timing" }]),
		);
		expect(context.entries).toHaveLength(agents.length);
		await runtime.dispose();

		const resumed = new CodingAgentSubagentStatePersistence({ restore: () => {} });
		await resumed.initialize(conversationDocument(entries), context.value);
		resumed.recordSnapshots(agents);
		resumed.recordSnapshots(
			agents.map((agent, i) => (i ? agent : { ...agent, usage: { ...agent.usage, input: 42 } })),
		);
		await resumed.flush();
		expect(context.entries.slice(agents.length)).toMatchObject([
			{ data: { snapshot: { id: "child-0", usage: { input: 42 } } } },
		]);
		expect(resumed.readResults("child-0")).toEqual(["done"]);
		await resumed.dispose();
	});

	it("复用已校验的节点，前缀被外部替换时仍恢复原有代理", async () => {
		const runtime = new CodingAgentSubagentStatePersistence({ restore: () => {} });
		const context = recordingContext();
		const initial = snapshot("child", "completed");
		let reads = 0;
		const entry = {
			...customEntry("state", {}),
			get data() {
				reads++;
				return { version: 1, event: "upsert", snapshot: initial };
			},
		};
		await runtime.initialize(conversationDocument([entry]), context.value);
		const before = reads;
		const other = { ...customEntry("other", {}), customType: "other" };
		await runtime.onDocumentChanged(conversationDocument([entry, other]));
		expect(reads).toBe(before);
		await runtime.onDocumentChanged(
			conversationDocument([customEntry("state", { version: 1, event: "remove", id: initial.id }), other]),
		);
		expect(context.entries).toMatchObject([{ data: { event: "upsert", snapshot: initial } }]);
		await runtime.dispose();
	});

	it("reasserts session-level state after an external document rewrite removes its entries", async () => {
		let sequence = 0;
		const initial = snapshot("child-1", "completed");
		const runtime = new CodingAgentSubagentStatePersistence({
			restore: () => {},
			createEntryId: () => `repair-${++sequence}`,
			now: () => 1,
		});
		const context = recordingContext();
		await runtime.initialize(
			conversationDocument([
				customEntry("state-1", {
					version: 1,
					event: "upsert",
					snapshot: initial,
				}),
				customEntry("delivery-1", {
					version: 1,
					event: "delivery_claimed",
					id: initial.id,
					generation: initial.generation,
				}),
			]),
			context.value,
		);

		await runtime.onDocumentChanged(conversationDocument([]));

		expect(context.entries.map(({ data }) => data)).toEqual([
			{
				version: 1,
				event: "upsert",
				snapshot: initial,
			},
			{
				version: 1,
				event: "delivery_claimed",
				id: initial.id,
				generation: initial.generation,
			},
		]);
		await runtime.dispose();
	});
});

function recordingContext(): {
	readonly entries: RuntimeCustomEntryInput[];
	readonly value: RuntimeDocumentParticipantContext;
} {
	const entries: RuntimeCustomEntryInput[] = [];
	return {
		entries,
		value: {
			async appendCustomEntry(entry) {
				entries.push(entry);
			},
		},
	};
}

function conversationDocument(entries: ConversationDocument["entries"]): ConversationDocument {
	return {
		identity: { sessionId: "root-session", createdAt: 1 },
		journalVersion: 0,
		revision: entries.length,
		entries,
		activeLeafId: null,
	};
}

function customEntry(id: string, data: unknown): ConversationDocument["entries"][number] {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-07-29T00:00:00.000Z",
		customType: CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE,
		data,
	};
}

function snapshot(id: string, status: SubagentStatus): CodingAgentSubagentSnapshot {
	return {
		id,
		taskName: "inspect_repo",
		path: "/root/inspect_repo",
		agentType: "explorer",
		status,
		task: "Inspect repository",
		parentSessionId: "root-session",
		sessionFile: `C:\\sessions\\.subagents\\root-session\\${id}.conversation.jsonl`,
		startedAt: 1,
		endedAt: 2,
		finalText: "done",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
		generation: 1,
	};
}
