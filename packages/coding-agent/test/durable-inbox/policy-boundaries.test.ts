import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	CompactionTask,
	type Conversation,
	ConversationBusy,
	defineDoc,
	defineExtension,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type SubmissionDraft,
	type TaskId,
	UserEntry,
} from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { controls, type Intent, open, policy } from "../durable-extension/policy.js";
import { gate } from "./memory-session.js";

it.each(["write", "reset"] as const)("重新准备请求不提前消费 %s 或中断原提交", async (kind) => {
	const prepared = gate();
	const resume = gate();
	const frames: unknown[][] = [];
	let intent: Intent | undefined;
	const extension = defineExtension({
		name: "hold-preparation",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_request, _api, context) {
					prepared.release();
					await awaitWithContext(resume.reached, context);
					return undefined;
				},
			}),
		],
	});
	const { root, faux } = await open(
		[
			(request) => {
				frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("combined");
			},
		],
		policy(() => intent),
		extension,
	);
	const first = await root.submit({ type: "input", content: "original" }, ctx);
	try {
		await prepared.reached;
		const selected = await root.submit({ type: "input", content: "priority" }, ctx);
		intent = { runId: first.id, priority: selected.id };
		if (kind === "reset") await root.reset("new context", ctx);
		else
			await root.submit(
				{
					type: "write",
					entry: { kind: "test.context", model: [{ role: "user", content: "future", timestamp: 1 }] },
				},
				ctx,
			);
		resume.release();
		await root.waitForIdle(ctx);
		const original = await first.status(ctx);
		expect(original.status).toBe("done");
		if (original.status !== "done" || original.type !== "input") throw new Error("Original was not answered");
		expect(await selected.status(ctx)).toMatchObject({ status: "done", answer: original.answer });
		expect(frames).toEqual([["original", "priority"]]);
		expect(faux.state.callCount).toBe(1);
		const history = (await root.entries({ order: "ascending" }, 10, undefined, ctx)).items;
		expect(history.at(-1)?.kind).toBe(kind === "reset" ? "pi.reset" : "test.context");
		expect(history.at(-2)?.id).toBe(original.answer);
	} finally {
		resume.release();
	}
});

// continue 和重置不是用户输入，不可指望选择空数组阻止它们；在准入事务内检查产品屏障。
function admitControl(root: Conversation, draft: SubmissionDraft) {
	return root.commit(async (tx) => {
		if ((await tx.doc(controls, root.id)).order.includes("compact")) throw new ConversationBusy(root.id);
		return root.admit(tx, draft);
	}, ctx);
}

it("显式继续可以处理独立上下文，但不能同时取走暂停中的用户输入", async () => {
	const frames: unknown[][] = [];
	const { root, harness, faux } = await open(
		[
			(request) => {
				frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("reply");
			},
		],
		policy(),
	);
	await root.commit(async (tx) => {
		(await tx.doc(controls, root.id)).paused = true;
	}, ctx);
	const pending = await root.submit({ type: "input", content: "pending" }, ctx);
	await admitControl(root, {
		type: "write",
		entry: { kind: "test.context", model: [{ role: "user", content: "notice", timestamp: 1 }] },
	});
	const id = await admitControl(root, { type: "continue", requestId: "notice" });
	await root.waitForIdle(ctx);
	expect(await (await harness.submission(id, ctx))?.status(ctx)).toMatchObject({ type: "continue", status: "done" });
	expect(await pending.status(ctx)).toMatchObject({ status: "queued" });
	expect((await harness.snapshot(controls, root.id, ctx))?.paused).toBe(true);
	expect(frames).toEqual([["notice"]]);
	expect(faux.state.callCount).toBe(1);
});

const barrierBinding = defineDoc<{ task?: TaskId; revision: number }>({
	kind: "tengen.test.barrier",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ revision: 0 }),
	checkpointWhen: () => true,
});

it.each(["failed", "aborted"] as const)(
	"压缩 %s 后关闭重开，核验原任务再原子释放一次，旧上下文仍可用",
	async (status) => {
		const directory = await mkdtemp(join(import.meta.dirname, ".barrier-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const entered = gate();
		const release = gate();
		const extension = defineExtension({
			name: "blocked-compaction",
			hooks: [
				hook(CompactionTask, {
					async beforeCompact(_range, _api, context) {
						entered.release();
						await awaitWithContext(release.reached, context);
						return undefined;
					},
				}),
			],
		});
		const { root, harness, faux } = await open(
			[
				fauxAssistantMessage("seed answer"),
				fauxAssistantMessage("recent answer"),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary unavailable" }),
			],
			policy(),
			extension,
			directory,
		);
		for (const content of ["seed", "recent"]) {
			expect((await (await root.submit({ type: "input", content }, ctx)).wait(ctx)).status).toBe("done");
		}
		await root.waitForIdle(ctx);
		await root.commit(async (tx) => {
			const state = await tx.doc(controls, root.id);
			state.order = ["compact"];
			state.revision++;
		}, ctx);
		const task = await root.compact(undefined, ctx);
		const result = harness.waitForTask(task, ctx);
		await Promise.race([
			entered.reached,
			result.then(() => {
				throw new Error("Compaction skipped");
			}),
		]);
		await root.commit(async (tx) => {
			const binding = await tx.doc(barrierBinding, root.id);
			binding.task = task;
			binding.revision = (await tx.doc(controls, root.id)).revision;
		}, ctx);
		const pending = await root.submit({ type: "input", content: "pending", whenBusy: "steer" }, ctx);
		try {
			expect((await pending.status(ctx)).status).toBe("queued");
			await expect(admitControl(root, { type: "continue", requestId: "blocked" })).rejects.toBeInstanceOf(
				ConversationBusy,
			);
			await expect(
				admitControl(root, { type: "write", requestId: "reset", entry: { kind: "pi.reset", head: "self" } }),
			).rejects.toBeInstanceOf(ConversationBusy);
			expect(
				await root.commit(
					async (tx) => [
						await tx.submissionByRequest(root.id, "blocked"),
						await tx.submissionByRequest(root.id, "reset"),
					],
					ctx,
				),
			).toEqual([undefined, undefined]);
			expect(faux.state.callCount).toBe(2);
			if (status === "aborted") await harness.abortTask(task, ctx);
		} finally {
			release.release();
		}
		expect((await result).state.outcome.status).toBe(status);
		expect(faux.state.callCount).toBe(status === "failed" ? 3 : 2);
		await harness.close(ctx);
		const frames: unknown[][] = [];
		const restored = await open(
			[
				(request) => {
					frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
					return fauxAssistantMessage("recovered");
				},
			],
			policy(),
			extension,
			directory,
		);
		expect((await restored.harness.snapshot(InboxDoc, restored.root.id, ctx))?.items).toMatchObject([
			{ id: pending.id },
		]);
		expect((await restored.harness.snapshot(LiveDoc, restored.root.id, ctx))?.compactions).toBeUndefined();
		const releaseOnce = () =>
			restored.root.commit(async (tx) => {
				const binding = await tx.doc(barrierBinding, restored.root.id);
				const state = await tx.doc(controls, restored.root.id);
				if (!binding.task || state.revision !== binding.revision || state.order[0] !== "compact") return [];
				const record = await tx.task(binding.task);
				if (
					record?.conversationId !== restored.root.id ||
					record.kind !== CompactionTask.definition.name ||
					record.state.status !== "terminal" ||
					!["failed", "aborted"].includes(record.state.outcome.status)
				)
					throw new Error("Unverified task");
				delete binding.task;
				state.order.shift();
				state.revision++;
				return restored.root.releaseInbox(tx);
			}, ctx);
		expect(await Promise.all([releaseOnce(), releaseOnce()])).toEqual([[pending.id], []]);
		await restored.root.waitForIdle(ctx);
		expect(frames).toEqual([["seed", "recent", "pending"]]);
		const history = (await restored.root.entries({ order: "ascending" }, 20, undefined, ctx)).items;
		expect(history.filter(CompactionEntry.is)).toHaveLength(0);
		expect(history.filter(UserEntry.is)).toHaveLength(3);
		expect(await (await restored.harness.submission(pending.id, ctx))?.status(ctx)).toMatchObject({ status: "done" });
	},
);
