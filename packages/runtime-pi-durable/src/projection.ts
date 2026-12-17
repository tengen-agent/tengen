import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import {
	type CommitPublication,
	CompactionEntry,
	type Conversation,
	type Cursor,
	type EntryRecord,
	ROOT_CONVERSATION_ID,
	type Storage,
	type SubmissionRecord,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { Message } from "@tengen/ai";
import type { RuntimeTurnPrompt, RuntimeTurnPromptOutcome } from "@tengen/runtime-core";
import {
	type ConversationDocument,
	type ConversationDocumentEntry,
	type ConversationDocumentIdentity,
	createEmptyConversationDocument,
} from "@tengen/runtime-core/conversation";
import type { SessionEvents } from "./events.js";
import { restoreInput } from "./input.js";
import { assistantMessage } from "./model.js";

export async function submissions(storage: Storage, selected = ROOT_CONVERSATION_ID, at?: number) {
	const records: SubmissionRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanSubmissions({ order: "ascending" }, 128, cursor, ctx);
		records.push(
			...page.items.filter(
				(s) =>
					s.conversationId === selected ||
					(at !== undefined &&
						s.conversationId === ROOT_CONVERSATION_ID &&
						s.type === "input" &&
						s.entry !== undefined &&
						s.entry <= at),
			),
		);
		cursor = page.next;
	} while (cursor);
	return records;
}

function message(value: PiMessage): Message {
	if (value.role === "assistant") return assistantMessage(value);
	if (value.role === "system") throw new Error("Invalid Durable message role");
	return value;
}

export function turn(id: number) {
	return `pi:turn:${id}`;
}

export class Projection {
	document: ConversationDocument;
	active?: number;
	private lastTurn?: string;
	readonly inputs: (RuntimeTurnPrompt | undefined)[] = [];
	private restoring = true;
	private readonly users = new Map<number, { messageId: string; run: number }>();
	private readonly leaders = new Map<number, number>();
	private readonly failures = new Map<string, string>();
	private expected: string[] = [];
	private readonly results = new Map<string, EntryRecord>();
	private readonly entries: ConversationDocumentEntry[] = [];

	constructor(
		identity: ConversationDocumentIdentity,
		private readonly window: () => number,
		private readonly selected = ROOT_CONVERSATION_ID,
	) {
		this.document = createEmptyConversationDocument(identity);
	}

	async restore(root: Conversation, records: SubmissionRecord[], joined: Record<string, number>) {
		for (const record of records) this.link(record, joined[String(record.id)] ?? record.id);
		let cursor: Cursor | undefined;
		do {
			const page = await root.entries({ order: "ascending" }, 64, cursor, ctx);
			for (const entry of page.items) this.apply(entry);
			cursor = page.next;
		} while (cursor);
		this.restoring = false;
		this.document = { ...this.document, entries: [...this.entries] };
	}

	private link(record: SubmissionRecord, leader: number) {
		if (record.type === "input" && record.entry !== undefined) {
			if (!record.requestId?.startsWith("user:")) throw new Error("Unknown Durable input owner");
			this.users.set(record.entry, { messageId: record.requestId.slice(5), run: leader });
			this.leaders.set(record.id, leader);
		}
	}

	advance({ changes }: CommitPublication, events: SessionEvents): SubmissionRecord | undefined {
		const submissions = changes.flatMap((c) =>
			c.type === "submission" && c.value.conversationId === this.selected && c.value.type !== "write"
				? [c.value]
				: [],
		);
		const placed = submissions.filter((s) => s.status === "placed").sort((a, b) => (a.entry ?? 0) - (b.entry ?? 0));
		if (this.active === undefined && placed.length) {
			this.inputs.length = 0;
			this.active = placed[0].id;
			events.emit({ type: "conversation.turn.started", turnId: turn(this.active) });
		}
		for (const record of placed) this.link(record, this.active ?? record.id);
		const entries = changes
			.flatMap((c) => (c.type === "entry" && c.value.conversationId === this.selected ? [c.value] : []))
			.sort((a, b) => a.id - b.id);
		for (const entry of entries) this.apply(entry, events);
		const terminal = submissions.find(
			(s) => s.id === this.active && (s.status === "done" || s.status === "unanswered"),
		);
		if (!terminal) return;
		const turnId = turn(terminal.id);
		const result = this.outcome(terminal);
		this.active = undefined;
		if (result.error) events.emit({ type: "conversation.turn.failed", turnId, error: result.error });
		else if (result.status === "cancelled") events.emit({ type: "conversation.turn.cancelled", turnId });
		else {
			const last = this.document.entries.at(-1);
			const stopReason =
				last?.type === "message" &&
				last.message &&
				typeof last.message === "object" &&
				"stopReason" in last.message &&
				last.message.stopReason === "length"
					? "length"
					: "stop";
			events.emit({ type: "conversation.turn.completed", turnId, stopReason });
		}
		return terminal;
	}

	outcome(record: SubmissionRecord): RuntimeTurnPromptOutcome {
		const turnId = turn(this.leaders.get(record.id) ?? record.id);
		if (record.status === "done") return { status: "completed", turnId };
		if (record.reason === "aborted") return { status: "cancelled", turnId };
		const code = this.failures.get(turnId) ?? record.reason ?? "DURABLE_FAILED";
		return {
			status: "failed",
			turnId,
			error: {
				code,
				message: code,
				origin: record.reason === "model_error" ? "provider" : "runtime",
				retryable: false,
			},
		};
	}

	private apply(entry: EntryRecord, events?: SessionEvents) {
		if (entry.kind === "tengen.continue" && typeof entry.data === "number") {
			this.lastTurn = turn(entry.data);
			return;
		}
		if (entry.kind === "tengen.name" && typeof entry.data === "string") {
			this.document = { ...this.document, name: entry.data, revision: this.document.revision + 1 };
			return;
		}
		const raw = entry.model?.[0];
		if (!raw || raw.role === "system") return;
		if (CompactionEntry.is(entry)) {
			if (raw.role !== "user" || !entry.head) throw new Error("Invalid Durable summary");
			const text =
				typeof raw.content === "string"
					? raw.content
					: raw.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
			this.append({
				...this.base(entry, raw.timestamp),
				type: "compaction",
				summary: text,
				summaryMessage: raw,
				firstKeptEntryId: `pi:entry:${entry.head}`,
				tokensBefore: this.tokens,
			});
			return;
		}
		if (raw.role === "toolResult") {
			this.results.set(raw.toolCallId, entry);
			while (this.expected.length && this.results.has(this.expected[0])) {
				const id = this.expected.shift()!;
				const result = this.results.get(id)!;
				this.results.delete(id);
				this.appendMessage(result, message(result.model![0]), events);
			}
			return;
		}
		if (raw.role === "assistant")
			this.expected = raw.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
		this.appendMessage(entry, message(raw), events);
	}

	tokens = 0;
	private appendMessage(entry: EntryRecord, value: Message, events?: SessionEvents) {
		const user = this.users.get(entry.id);
		if (user) this.lastTurn = turn(user.run);
		const turnId = this.lastTurn;
		if (!turnId || (value.role === "user" && !user && !(UserEntry.is(entry) && entry.byTaskId)))
			throw new Error("Unlinked Durable entry");
		const messageId = user?.messageId ?? `pi:message:${entry.id}`;
		const base = this.base(entry, value.timestamp);
		const input = user && value.role === "user" ? restoreInput(value.content, messageId, entry.data) : undefined;
		if (value.role === "user" && !this.restoring) this.inputs.push(input);
		if (input?.attachments && value.role === "user")
			this.append({
				...base,
				type: "message",
				kind: "user",
				author: { kind: "user", id: "user" },
				turnId,
				message: value,
				attachments: input.attachments,
			});
		else this.append({ ...base, type: "message", messageId, turnId, message: value });
		events?.emit({ type: "conversation.message.appended", entryId: base.id, messageId, turnId, message: value });
		if (value.role === "assistant") {
			if (value.failure) this.failures.set(turnId, value.failure.code);
			const { input, output, cacheRead, cacheWrite } = value.usage;
			this.tokens = value.usage.totalTokens;
			events?.emit({
				type: "usage.update",
				input,
				output,
				cacheRead,
				cacheWrite,
				cacheUsageReporting: value.usage.cacheUsageReporting,
				costTotal: value.usage.cost.total,
				contextPercent: null,
				contextWindow: this.window(),
				model: { api: value.api, provider: value.provider, id: value.model },
			});
		}
	}
	private base(entry: EntryRecord, timestamp: number) {
		return {
			id: `pi:entry:${entry.id}`,
			parentId: this.document.activeLeafId,
			timestamp: new Date(timestamp).toISOString(),
		};
	}
	private append(entry: ConversationDocumentEntry) {
		this.entries.push(entry);
		this.document = {
			...this.document,
			entries: this.restoring ? this.entries : [...this.entries],
			activeLeafId: entry.id,
			revision: this.document.revision + 1,
			journalVersion: this.entries.length,
		};
	}
}
