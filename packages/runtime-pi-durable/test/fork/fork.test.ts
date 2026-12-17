import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as answer, createModels, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	CompactionEntry,
	CompactionTask,
	type Conversation,
	type ConversationId,
	type Cursor,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
	hook,
	ProviderDoc,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { expect, it, onTestFinished } from "vitest";

const branch = { ownership: { kind: "ownerless" } } as const;
const summary = "checkpoint: accepted";

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".fork-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const effects: string[] = [];
	const summaries: ConversationId[] = [];
	async function open() {
		const fake = fauxProvider();
		const models = createModels();
		models.setProvider(fake.provider);
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "fixture",
				tools: [
					defineTool({
						name: "issue",
						description: "Record the requested ticket",
						parameters: obj({ label: str() }),
						replay: "unsafe",
						async execute({ label }) {
							effects.push(label);
							return { output: [{ type: "text", text: "receipt-1" }] };
						},
					}),
				],
				hooks: [
					hook(CompactionTask, {
						beforeCompact(_range, api) {
							summaries.push(api.conversationId);
							return { kind: "summary", summary };
						},
					}),
				],
			}),
		);
		const storage = await openNodeSqliteStorage(join(directory, "family.sqlite"));
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } },
			},
			ctx,
		);
		onTestFinished(() => harness.close(ctx));
		const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		return { harness, root, fake };
	}
	return { open, effects, summaries };
}

async function send(conversation: Conversation, content: string, requestId = content) {
	const submission = await conversation.submit({ type: "input", requestId, content }, ctx);
	const result = await submission.wait(ctx);
	if (result.type !== "input" || result.status !== "done") throw new Error(`Unexpected submission: ${result.status}`);
	return result;
}

async function history(conversation: Conversation) {
	const entries: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ order: "ascending" }, 2, cursor, ctx);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor);
	return entries;
}

it("同库 Fork 继承切点而非最新摘要；重开三支分别续问，保留原始历史且工具只执行一次", async () => {
	const { open, effects, summaries } = await fixture();
	const { harness, root, fake } = await open();
	fake.setResponses([
		answer(fauxToolCall("issue", { label: "one" }, { id: "issue-1" }), { stopReason: "toolUse" }),
		answer("ticket created"),
		answer("recent answer"),
	]);
	const seed = await send(root, "original request");
	const prefix = await history(root);
	const result = prefix.filter(ToolResultEntry.is);
	expect(result).toMatchObject([{ model: [{ role: "toolResult", toolCallId: "issue-1", isError: false }] }]);
	const before = await root.fork(seed.answer, branch, ctx);
	await send(root, "recent request");
	const original = await history(root);
	const task = await root.compact("Preserve the outcome", ctx);
	const { outcome } = (await harness.waitForTask(task, ctx)).state;
	if (outcome.status !== "completed" || !outcome.result.submissionId) throw new Error("Missing summary receipt");
	const write = await (await harness.submission(outcome.result.submissionId, ctx))?.wait(ctx);
	if (write?.type !== "write" || write.status !== "done") throw new Error("Missing committed summary");
	const after = await root.fork(write.entry, branch, ctx);
	const compacted = await history(root);
	expect(compacted.slice(0, -1)).toEqual(original);
	expect(compacted.filter(CompactionEntry.is).map((e) => e.id)).toEqual([write.entry]);
	expect(await history(before)).toEqual(prefix);
	expect(await history(after)).toEqual(compacted);
	expect((await before.context(ctx)).messages).toEqual((await root.context(ctx, { at: seed.answer })).messages);
	expect((await after.context(ctx)).head?.id).toBe(write.entry);
	expect(fake.state.callCount).toBe(3);
	await harness.close(ctx);

	const reloaded = await open();
	const old = await reloaded.harness.conversation(before.id, ctx);
	const recent = await reloaded.harness.conversation(after.id, ctx);
	if (!old || !recent) throw new Error("Fork disappeared after reopen");
	expect(await reloaded.harness.inspect(ctx)).toMatchObject({ scheduling: "paused", tasks: [], submissions: [] });
	const conversations = [reloaded.root, old, recent];
	const providers = await Promise.all(conversations.map((c) => reloaded.harness.snapshot(ProviderDoc, c.id, ctx)));
	expect(new Set(providers.map((p) => p?.sessionId).filter(Boolean)).size).toBe(3);
	expect(await Promise.all(conversations.map(history))).toEqual([compacted, prefix, compacted]);
	expect(reloaded.fake.state.callCount).toBe(0);
	const seen: string[] = [];
	const names = ["root-only", "before-only", "after-only"];
	reloaded.fake.setResponses(
		names.map((name) => (request) => {
			seen.push(JSON.stringify(request.messages));
			return answer(`reply ${name}`);
		}),
	);
	const submissions = [];
	for (const [index, conversation] of conversations.entries()) {
		// requestId 只在一支内幂等；重提本支原 ID 不能再次发起推理。
		const submitted = await send(conversation, names[index], "follow-up");
		submissions.push(submitted.id);
		expect(await send(conversation, names[index], "follow-up")).toEqual(submitted);
	}
	expect(new Set(submissions).size).toBe(3);
	for (const [index, conversation] of conversations.entries()) {
		const entries = await history(conversation);
		expect(entries.filter(ToolResultEntry.is)).toEqual(result);
		expect(entries.filter(UserEntry.is).map((e) => e.model?.[0]?.content)).toEqual([
			"original request",
			...(index === 1 ? [] : ["recent request"]),
			names[index],
		]);
		expect(entries.at(-1)?.conversationId).toBe(conversation.id);
		expect(seen[index]).toContain(names[index]);
		for (const other of names.filter((name) => name !== names[index])) expect(seen[index]).not.toContain(other);
		if (index === 1) {
			expect(seen[index]).toContain("receipt-1");
			expect(seen[index]).not.toContain(summary);
		} else {
			expect(seen[index]).toContain(summary);
			expect(seen[index]).not.toContain("receipt-1");
		}
	}
	expect(summaries).toEqual([root.id]);
	expect(effects).toEqual(["one"]);
	expect(reloaded.fake.state.callCount).toBe(3);
	await reloaded.harness.close(ctx);

	// 再次打开后重提原始工具请求和各支续问：读原回执，不补跑任务。
	const final = await open();
	expect(await send(final.root, "original request")).toEqual(seed);
	for (const [index, source] of conversations.entries()) {
		const reopened = await final.harness.conversation(source.id, ctx);
		if (!reopened) throw new Error("Missing branch");
		const replay = await send(reopened, names[index], "follow-up");
		expect(replay.id).toBe(submissions[index]);
		const entries = await history(reopened);
		expect(entries.at(-1)).toMatchObject({
			id: replay.answer,
			model: [{ content: [{ type: "text", text: `reply ${names[index]}` }] }],
		});
		expect(entries.filter(ToolResultEntry.is)).toEqual(result);
	}
	expect(final.fake.state.callCount).toBe(0);
	expect(effects).toEqual(["one"]);
	expect(summaries).toEqual([root.id]);
});

it("另一个分支的私有切点不可用于 Fork，拒绝后不新增会话或任务", async () => {
	const { open } = await fixture();
	const { harness, root, fake } = await open();
	fake.setResponses([answer("shared"), answer("private")]);
	const shared = await send(root, "common");
	const other = await root.fork(shared.answer, branch, ctx);
	const own = await send(other, "private input");
	await expect(root.fork(own.answer, branch, ctx)).rejects.toThrow(/not visible/);
	// 可见性不等于准入：继承的原消息不把父支 requestId 注册成新支的提交。
	expect(await harness.commit((tx) => tx.submissionByRequest(other.id, "common"), ctx)).toBeUndefined();
	const records = await harness.commit((tx) => tx.scanConversations({ order: "ascending" }, 10), ctx);
	expect(records.items.map((c) => c.owner)).toEqual([undefined, undefined]);
	expect(records.items.map(({ id, parent }) => ({ id, parent }))).toEqual([
		{ id: root.id, parent: undefined },
		{ id: other.id, parent: { conversationId: root.id, at: shared.answer } },
	]);
	expect(await harness.inspect(ctx)).toMatchObject({ tasks: [], submissions: [] });
	expect(JSON.stringify(await history(root))).not.toContain("private");
	expect(fake.state.callCount).toBe(2);
});
