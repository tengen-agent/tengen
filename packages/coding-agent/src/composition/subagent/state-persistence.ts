import type {
	ConversationDocument,
	RuntimeDocumentParticipant,
	RuntimeDocumentParticipantContext,
} from "@tengen/runtime-core";
import type { StoredSessionEvent } from "@tengen/runtime-core/kernel";
import type { SubagentDeliveryMarker } from "@tengen/runtime-subagents";
import { z } from "zod";
import type { CodingAgentSubagentSnapshot } from "../../runtime-contracts/index.js";
import { createLocalSubagentId } from "./local-id.js";
import { writeScopeSchema } from "./managed-task-context.js";

export const CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE = "subagent_state_v1";

const MANAGED_STATE = "subagent_state_v2";
const SubagentStatusSchema = z.enum(["queued", "pending", "running", "completed", "failed", "interrupted"]);
const SubagentUsageSchema = z
	.object({
		input: z.number().finite(),
		output: z.number().finite(),
		cacheRead: z.number().finite(),
		cacheWrite: z.number().finite(),
		costTotal: z.number().finite(),
	})
	.strict();
const grantSchema = z.strictObject({
	policy: z.string(),
	follow: z.boolean(),
	writeScope: writeScopeSchema.optional(),
});
export type SubagentGrant = z.infer<typeof grantSchema>;
const SubagentSnapshotSchema = z
	.object({
		id: z.string().min(1),
		taskName: z.string().min(1),
		path: z.string().min(1),
		agentType: z.string().min(1),
		status: SubagentStatusSchema,
		task: z.string(),
		parentSessionId: z.string().min(1),
		originToolCallId: z.string().min(1).optional(),
		sessionFile: z.string().min(1).optional(),
		startedAt: z.number().finite(),
		endedAt: z.number().finite().optional(),
		finalText: z.string().optional(),
		errorMessage: z.string().optional(),
		errorCode: z.string().optional(),
		usage: SubagentUsageSchema,
		generation: z.number().int().nonnegative(),
		todoProgress: z
			.object({
				done: z.number().int().nonnegative(),
				total: z.number().int().nonnegative(),
			})
			.strict()
			.optional(),
		title: z.string().optional(),
		alias: z.string().optional(),
		typeLabel: z.string().optional(),
		modelKey: z.string().optional(),
		thinkingLevel: z.string().optional(),
		resultCount: z.number().int().nonnegative().optional(),
		queuedCount: z.number().int().nonnegative().optional(),
		executionStartedAt: z.number().finite().optional(),
		deliveryMode: z.enum(["terminal", "batch"]).optional(),
		batchId: z.string().min(1).optional(),
	})
	.strict();
const SubagentStateEventSchema = z.discriminatedUnion("event", [
	z
		.object({
			version: z.literal(1),
			event: z.literal("upsert"),
			snapshot: SubagentSnapshotSchema,
			grant: grantSchema.optional(),
		})
		.strict(),
	z
		.object({
			version: z.literal(1),
			event: z.literal("remove"),
			id: z.string().min(1),
		})
		.strict(),
	z
		.object({
			version: z.literal(1),
			event: z.literal("delivery_claimed"),
			id: z.string().min(1),
			generation: z.number().int().nonnegative(),
		})
		.strict(),
]);

type SubagentStateEvent = z.infer<typeof SubagentStateEventSchema>;

export interface CodingAgentSubagentRecoveryState {
	readonly agents: readonly CodingAgentSubagentSnapshot[];
	readonly delivered: readonly SubagentDeliveryMarker[];
}

export interface CodingAgentSubagentStatePersistenceOptions {
	readonly restore: (state: CodingAgentSubagentRecoveryState) => void | Promise<void>;
	readonly readGrant?: (id: string) => SubagentGrant | undefined;
	readonly restoreGrant?: (id: string, grant: SubagentGrant) => void;
	readonly parentSessionId?: string;
	readonly onRecoveryIssue?: (message: string) => void;
	readonly createEntryId?: () => string;
	readonly now?: () => number;
}

/**
 * 将 Coding Agent Session-local Subagent 状态映射为父 Conversation Document 的增量事件。
 *
 * Runtime Subagent Coordinator 不依赖存储；该 Participant 只负责持久化校验、折叠与串行提交。
 */
export class CodingAgentSubagentStatePersistence implements RuntimeDocumentParticipant {
	private readonly createEntryId: () => string;
	private readonly now: () => number;
	private readonly knownAgents = new Map<string, CodingAgentSubagentSnapshot>();
	// 每次成功的终态 upsert 已含正文；以此作单一持久化事实，避免跨文档二次提交。
	private readonly results = new Map<string, Map<number, string>>();
	private readonly delivered = new Map<string, SubagentDeliveryMarker>();
	private persistenceError?: Error;

	readResults(id: string): readonly string[] {
		return [...(this.results.get(id)?.values() ?? [])];
	}
	private indexResult(snapshot: CodingAgentSubagentSnapshot): void {
		if (snapshot.resultCount === undefined || snapshot.status !== "completed" || !snapshot.finalText?.trim()) return;
		const history = this.results.get(snapshot.id) ?? new Map<number, string>();
		history.set(snapshot.generation, snapshot.finalText);
		this.results.set(snapshot.id, history);
	}
	projectResult(snapshot: CodingAgentSubagentSnapshot): CodingAgentSubagentSnapshot {
		const history = this.results.get(snapshot.id);
		const add = snapshot.status === "completed" && snapshot.finalText?.trim() && !history?.has(snapshot.generation);
		return { ...snapshot, resultCount: (history?.size ?? 0) + (add ? 1 : 0) };
	}
	private context: RuntimeDocumentParticipantContext | undefined;
	private persistenceTail: Promise<void> = Promise.resolve();
	private latestPersistence: Promise<void> = Promise.resolve();
	private documentWriteDepth = 0;
	private initialized = false;
	private disposed = false;

	constructor(private readonly options: CodingAgentSubagentStatePersistenceOptions) {
		this.createEntryId = options.createEntryId ?? createLocalSubagentId;
		this.now = options.now ?? Date.now;
	}

	async initialize(document: ConversationDocument, context: RuntimeDocumentParticipantContext): Promise<void> {
		if (this.initialized) throw new Error("Coding Agent Subagent state persistence is already initialized");
		this.initialized = true;
		this.context = context;
		const state = this.readRecoveryState(document, true);
		for (const snapshot of state.agents) this.knownAgents.set(snapshot.id, cloneSnapshot(snapshot));
		for (const marker of state.delivered) this.delivered.set(deliveryKey(marker), marker);
		await this.options.restore(state);
	}

	async onDocumentChanged(document: ConversationDocument): Promise<void> {
		if (this.disposed || !this.initialized || this.documentWriteDepth > 0) return;
		const persisted = this.readRecoveryState(document);
		const persistedAgents = new Map(persisted.agents.map((snapshot) => [snapshot.id, snapshot]));
		const persistedDeliveries = new Set(persisted.delivered.map(deliveryKey));
		for (const [id, snapshot] of this.knownAgents) {
			const current = persistedAgents.get(id);
			if (!current || !snapshotsEqual(current, snapshot)) {
				this.schedule({ version: 1, event: "upsert", snapshot });
			}
		}
		for (const id of persistedAgents.keys()) {
			if (!this.knownAgents.has(id)) this.schedule({ version: 1, event: "remove", id });
		}
		for (const [key, marker] of this.delivered) {
			if (persistedDeliveries.has(key)) continue;
			this.schedule({
				version: 1,
				event: "delivery_claimed",
				id: marker.id,
				generation: marker.generation,
			});
		}
		await this.flush();
	}

	async onSessionEvent(event: StoredSessionEvent): Promise<void> {
		if (event.type === "message.appended" && event.message.role === "toolResult") {
			await this.flush();
			return;
		}
		if (event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed") {
			await this.flush();
		}
	}

	recordSnapshots(agents: readonly CodingAgentSubagentSnapshot[]): void {
		if (this.disposed) return;
		const next = new Map(agents.map((snapshot) => [snapshot.id, cloneSnapshot(snapshot)]));
		for (const [id, snapshot] of next) {
			const previous = this.knownAgents.get(id);
			if (previous && snapshotsEqual(previous, snapshot)) continue;
			this.indexResult(snapshot);
			this.schedule({ version: 1, event: "upsert", snapshot });
		}
		for (const id of this.knownAgents.keys()) {
			if (!next.has(id)) this.schedule({ version: 1, event: "remove", id });
		}
		this.knownAgents.clear();
		for (const [id, snapshot] of next) this.knownAgents.set(id, snapshot);
	}

	recordDelivery(marker: SubagentDeliveryMarker): void {
		if (this.disposed) return;
		const key = deliveryKey(marker);
		if (this.delivered.has(key)) return;
		this.delivered.set(key, marker);
		this.schedule({
			version: 1,
			event: "delivery_claimed",
			id: marker.id,
			generation: marker.generation,
		});
	}

	async flush(): Promise<void> {
		await this.latestPersistence;
		if (this.persistenceError) throw this.persistenceError;
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.flush();
		this.context = undefined;
	}

	private recoveredEntries: ConversationDocument["entries"] = [];
	private readonly recoveredAgents = new Map<string, CodingAgentSubagentSnapshot>();
	private readonly recoveredDeliveries = new Map<string, SubagentDeliveryMarker>();

	private readRecoveryState(document: ConversationDocument, index = false): CodingAgentSubagentRecoveryState {
		const agents = this.recoveredAgents;
		const delivered = this.recoveredDeliveries;
		// 历史可能被重写。只有完整前缀仍是同一批不可变节点，才跳过已校验记录。
		const previous = this.recoveredEntries;
		const appended =
			previous.length <= document.entries.length &&
			(previous === document.entries || previous.every((entry, i) => entry === document.entries[i]));
		if (!appended) {
			agents.clear();
			delivered.clear();
		}
		for (let i = appended ? previous.length : 0; i < document.entries.length; i++) {
			const entry = document.entries[i];
			if (
				entry.type !== "custom" ||
				(entry.customType !== CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE && entry.customType !== MANAGED_STATE)
			)
				continue;
			const parsed = SubagentStateEventSchema.safeParse(entry.data);
			if (!parsed.success) {
				this.options.onRecoveryIssue?.(
					`Invalid ${CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE} entry "${entry.id}": ${z.prettifyError(parsed.error)}`,
				);
				continue;
			}
			const event = parsed.data;
			if (event.event === "upsert") {
				if (this.options.parentSessionId && event.snapshot.parentSessionId !== this.options.parentSessionId)
					continue;
				if (index) {
					this.indexResult(event.snapshot);
					if (event.grant) this.options.restoreGrant?.(event.snapshot.id, event.grant);
				}
				agents.set(event.snapshot.id, event.snapshot);
			}
			if (event.event === "remove") agents.delete(event.id);
			if (event.event === "delivery_claimed") {
				const marker = { id: event.id, generation: event.generation };
				delivered.set(deliveryKey(marker), marker);
			}
		}
		this.recoveredEntries = document.entries;
		return {
			agents: [...agents.values()].map(cloneSnapshot),
			delivered: [...delivered.values()],
		};
	}

	private schedule(event: SubagentStateEvent): void {
		const context = this.context;
		if (!context) return;
		const operation = this.persistenceTail.then(async () => {
			this.documentWriteDepth += 1;
			try {
				await context.appendCustomEntry({
					entryId: this.createEntryId(),
					customType:
						event.event === "upsert" && event.snapshot.resultCount !== undefined
							? MANAGED_STATE
							: CODING_AGENT_SUBAGENT_STATE_CUSTOM_TYPE,
					data:
						event.event === "upsert" && event.snapshot.resultCount !== undefined
							? { ...event, grant: this.options.readGrant?.(event.snapshot.id) }
							: event,
					timestamp: new Date(this.now()).toISOString(),
				});
			} finally {
				this.documentWriteDepth -= 1;
			}
		});
		this.latestPersistence = operation;
		this.persistenceTail = operation.catch((error: unknown) => {
			this.persistenceError = error instanceof Error ? error : new Error("Subagent state persistence failed");
			this.options.onRecoveryIssue?.("Subagent state persistence failed");
		});
	}
}

function deliveryKey(marker: SubagentDeliveryMarker): string {
	return `${marker.id}#${marker.generation}`;
}

function cloneSnapshot(snapshot: CodingAgentSubagentSnapshot): CodingAgentSubagentSnapshot {
	const { retryAttempt: _liveAttempt, ...persisted } = snapshot;
	return {
		...persisted,
		usage: { ...snapshot.usage },
		todoProgress: snapshot.todoProgress ? { ...snapshot.todoProgress } : undefined,
	};
}

const snapshotKeys = SubagentSnapshotSchema.keyof().options;
const usageKeys = SubagentUsageSchema.keyof().options;

function snapshotsEqual(left: CodingAgentSubagentSnapshot, right: CodingAgentSubagentSnapshot): boolean {
	// Zod 和调度器构造属性的顺序不同，缺省字段与显式 undefined 落盘后也没有区别。
	for (const key of snapshotKeys) {
		if (key !== "usage" && key !== "todoProgress" && left[key] !== right[key]) return false;
	}
	return (
		usageKeys.every((key) => left.usage[key] === right.usage[key]) &&
		left.todoProgress?.done === right.todoProgress?.done &&
		left.todoProgress?.total === right.todoProgress?.total
	);
}
