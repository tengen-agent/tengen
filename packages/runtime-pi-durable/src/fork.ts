import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	ROOT_CONVERSATION_ID,
	type Storage,
} from "@earendil-works/pi-durable";
import {
	conversationDocumentEntry,
	extractConversationEntryText,
	resolveConversationUserTurnTip,
} from "@tengen/runtime-core/conversation";
import { controls, inspectInbox, owner } from "./admission.js";
import type { DurableSession } from "./session.js";

/** 公开路径由控制面的可信会话目录解释。它只是路由，不是第二个数据库。 */
export interface DurableForkDirectory {
	allocate(source: { familyId: string; familyPath: string }): { sessionId: string; path: string };
	resolve(sessionId: string, path: string): { familyId: string; familyPath: string } | undefined;
}

export async function forkSession(session: DurableSession, entryId: string) {
	const { root, binding, forks } = session;
	session.assertOpen();
	if (!forks || root.id !== ROOT_CONVERSATION_ID) throw new Error("Unsupported isolated Durable operation: fork");
	return root.commit(async (tx) => {
		session.assertOpen();
		const { live, state, inbox } = await inspectInbox(tx, root.id);
		if (live.run || session.busy || state.operations?.length || state.barrier || state.compact || inbox.items.length)
			throw new Error("Durable fork requires idle session");
		const document = session.projection.document;
		const text = extractConversationEntryText(conversationDocumentEntry(document, entryId));
		const tip = resolveConversationUserTurnTip(document, entryId);
		// 并行结果按原调用顺序投影，投影末项不一定是物理提交水位。
		const index = document.entries.findIndex((entry) => entry.id === tip);
		if (index < 0) throw new Error("Invalid fork entry");
		const at = document.entries
			.slice(0, index + 1)
			.reduce((high, entry) => Math.max(high, Number(entry.id.slice("pi:entry:".length))), 0) as EntryId;
		if (!Number.isSafeInteger(at) || at <= 0) throw new Error("Invalid fork entry");
		const source = await tx.doc(owner, root.id);
		const family = { familyId: binding.sessionId, familyPath: session.path };
		const { sessionId, path } = forks.allocate(family);
		const route = forks.resolve(sessionId, path);
		if (
			!sessionId.trim() ||
			sessionId === source.sessionId ||
			!path.trim() ||
			path === session.path ||
			route?.familyId !== family.familyId ||
			route.familyPath !== family.familyPath ||
			source.forks?.some((r) => r.sessionId === sessionId || r.path === path)
		)
			throw new Error("Invalid Durable fork route");
		const child = await tx.forkConversation(root.id, at, { ownership: { kind: "ownerless" } });
		const target = await tx.doc(owner, child.id);
		Object.assign(target, {
			sessionId,
			agentId: binding.agentId,
			cwd: binding.cwd,
			revision: binding.revision,
			createdAt: Date.now(),
			defaultModelKey: source.defaultModelKey,
		});
		const branch = await tx.doc(controls, child.id);
		branch.joined = { ...state.joined };
		source.forks ??= [];
		source.forks.push({ sessionId, path, at, id: child.id });
		return { path, text };
	}, ctx);
}

/** 仅核验由根会话明确登记的 ownerless 分支。Task 所有的子会话另走父子预检。 */
export async function verifyForks(storage: Storage, sessionId: string, path: string | undefined) {
	const scope = { kind: "conversation" as const, conversationId: ROOT_CONVERSATION_ID };
	const descriptor = await storage.findDocument({ scope, kind: owner.definition.kind }, "current", ctx);
	const source = descriptor && (await storage.document(descriptor.id, "current", ctx))?.value;
	const forks = new Set<ConversationId>();
	let selected = ROOT_CONVERSATION_ID;
	let at: EntryId | undefined;
	const sessions = new Set([source?.sessionId]);
	const paths = new Set<string>();
	const expected = source?.forks ?? [];
	if (!Array.isArray(expected)) throw new Error("Invalid Durable fork directory");
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanConversations({}, 128, cursor, ctx);
		for (const row of page.items) {
			if (!row.parent || row.owner) continue;
			const link = expected.find((v) => v && typeof v === "object" && !Array.isArray(v) && v.id === row.id);
			if (
				!link ||
				typeof link !== "object" ||
				Array.isArray(link) ||
				row.parent.conversationId !== ROOT_CONVERSATION_ID ||
				link.at !== row.parent.at ||
				!(await storage.entry(ROOT_CONVERSATION_ID, row.parent.at, ctx))
			)
				throw new Error("Unverified Durable fork");
			const target = await storage.findDocument(
				{ scope: { ...scope, conversationId: row.id }, kind: owner.definition.kind },
				"current",
				ctx,
			);
			const child = target && (await storage.document(target.id, "current", ctx))?.value;
			if (
				!source ||
				!child ||
				typeof link.sessionId !== "string" ||
				!link.sessionId.trim() ||
				sessions.has(link.sessionId) ||
				typeof link.path !== "string" ||
				!link.path.trim() ||
				paths.has(link.path) ||
				child.sessionId !== link.sessionId ||
				child.agentId !== source.agentId ||
				child.cwd !== source.cwd ||
				child.revision !== source.revision
			)
				throw new Error("Unverified Durable fork owner");
			sessions.add(link.sessionId);
			paths.add(link.path);
			forks.add(row.id);
			if (path && link.sessionId === sessionId && link.path === path) {
				selected = row.id;
				at = row.parent.at;
			}
		}
		cursor = page.next;
	} while (cursor);
	if (forks.size !== expected.length || (path && selected === ROOT_CONVERSATION_ID))
		throw new Error("Missing Durable fork");
	return { forks, selected, at };
}
