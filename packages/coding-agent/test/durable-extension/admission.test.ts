import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	defineExtension,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type SubmissionId,
	type TaskId,
	UserEntry,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { gate } from "../durable-inbox/memory-session.js";
import { controls, type Intent, open, type Policy, policy } from "./policy.js";

it("准备期间到达的指定输入在原 Task 原尝试重新准备，撤回项不重现，只发一次真实模型请求", async () => {
	const started = gate();
	const proceed = gate();
	const attempts: { taskId: TaskId; attempt?: number; users: unknown[] }[] = [];
	const frames: unknown[][] = [];
	let intent: Intent | undefined;
	const extension = defineExtension({
		name: "final-admission",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const live = await api.snapshot(LiveDoc, api.conversationId, context);
					attempts.push({
						taskId: api.taskId,
						attempt: live?.generation?.attempt,
						users: messages.filter((m) => m.role === "user").map((m) => m.content),
					});
					if (attempts.length === 1) {
						started.release();
						await awaitWithContext(proceed.reached, context);
					}
					return undefined;
				},
			}),
		],
	});
	const { harness, root, faux } = await open(
		[
			(request) => {
				frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("combined");
			},
		],
		policy(() => intent),
		extension,
	);
	const active = await root.submit({ type: "input", content: "start", requestId: "start" }, ctx);
	try {
		await started.reached;
		const withdrawn = await root.submit({ type: "input", content: "withdrawn", whenBusy: "steer" }, ctx);
		const late = await root.commit(async (tx) => {
			const metadata = await tx.doc(controls, root.id);
			metadata.revision++;
			return root.admit(tx, { type: "input", content: "late", requestId: "late", whenBusy: "followUp" });
		}, ctx);
		intent = { runId: active.id, priority: late };
		expect(await withdrawn.abort(ctx)).toBe("aborted");
		expect(await root.commit((tx) => root.releaseInbox(tx), ctx)).toEqual([]);
		expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([
			{ id: late, mode: "followUp", content: "late" },
		]);
		expect(faux.state.callCount).toBe(0);
	} finally {
		proceed.release();
	}
	const result = await active.wait(ctx);
	expect(result.status).toBe("done");
	if (!intent?.priority) throw new Error("Missing priority submission");
	const submitted = await harness.submission(intent.priority, ctx);
	expect(await submitted?.wait(ctx)).toMatchObject({
		id: intent.priority,
		requestId: "late",
		status: "done",
		answer: result.answer,
	});
	await root.waitForIdle(ctx);
	expect(attempts).toEqual([
		{ taskId: attempts[0].taskId, attempt: 1, users: ["start"] },
		{ taskId: attempts[0].taskId, attempt: 1, users: ["start", "late"] },
	]);
	expect(frames).toEqual([["start", "late"]]);
	expect(faux.state.callCount).toBe(1);
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toEqual([]);
});

it.each(["priority", "stale", "barrier"] as const)(
	"%s：指定后入项优先必须同时满足原 run 身份和屏障约束",
	async (mode) => {
		const prepared = gate();
		const proceed = gate();
		const frames: unknown[][] = [];
		let intent: Intent | undefined;
		const extension = defineExtension({
			name: "pick-later",
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(_request, _api, context) {
						prepared.release();
						await awaitWithContext(proceed.reached, context);
						return undefined;
					},
				}),
			],
		});
		const { root, harness, faux } = await open(
			["first", "second", "third"].map((text) => (request) => {
				frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage(text);
			}),
			policy(() => intent),
			extension,
		);
		const active = await root.submit({ type: "input", content: "start" }, ctx);
		await prepared.reached;
		const earlier = await root.submit({ type: "input", content: "earlier" }, ctx);
		const late = await root.submit({ type: "input", content: "late" }, ctx);
		if (mode === "barrier")
			await root.commit(async (tx) => {
				const state = await tx.doc(controls, root.id);
				state.order = [earlier.id, "compact", late.id];
				state.revision++;
			}, ctx);
		intent = { runId: mode === "stale" ? late.id : active.id, priority: late.id };
		proceed.release();
		await root.waitForIdle(ctx);
		const first = await active.status(ctx);
		expect(first.status).toBe("done");
		expect((await earlier.status(ctx)).status).toBe("done");
		const last = await late.status(ctx);
		if (mode === "priority") {
			expect(frames).toEqual([
				["start", "late"],
				["start", "late", "earlier"],
			]);
			expect(last).toMatchObject({ status: "done", answer: first.answer });
		} else if (mode === "stale") {
			expect(frames).toEqual([["start"], ["start", "earlier"], ["start", "earlier", "late"]]);
			expect(last.answer).not.toBe(first.answer);
		} else {
			expect(frames).toEqual([["start"], ["start", "earlier"]]);
			expect(last.status).toBe("queued");
			expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([{ id: late.id }]);
		}
		expect(faux.state.callCount).toBe(frames.length);
	},
);

it("排在 reset 之后的输入在最终准入不可见，原请求先完成，后续请求才使用新上下文", async () => {
	const preparing = gate();
	const resume = gate();
	const frames: unknown[][] = [];
	let intent: Intent | undefined;
	const extension = defineExtension({
		name: "reset-guard",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_request, _api, context) {
					preparing.release();
					await awaitWithContext(resume.reached, context);
					return undefined;
				},
			}),
		],
	});
	const { root, faux } = await open(
		["first", "second"].map((text) => (request) => {
			frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
			return fauxAssistantMessage(text);
		}),
		policy(() => intent),
		extension,
	);
	const first = await root.submit({ type: "input", content: "old" }, ctx);
	await preparing.reached;
	await root.reset("handoff", ctx);
	const later = await root.submit({ type: "input", content: "new" }, ctx);
	intent = { runId: first.id, priority: later.id };
	resume.release();
	await root.waitForIdle(ctx);
	const a = await first.status(ctx);
	const b = await later.status(ctx);
	expect([a.status, b.status]).toEqual(["done", "done"]);
	expect(a.answer).not.toBe(b.answer);
	expect(frames).toEqual([["old"], ["handoff", "new"]]);
	expect(faux.state.callCount).toBe(2);
});

it("空闲准入可原位选择多项，先执行不可重排写入，保留每个原提交的身份和回答", async () => {
	const frames: unknown[][] = [];
	let selected: SubmissionId[] = [];
	const { root, harness, faux } = await open(
		[
			(request) => {
				frames.push(request.messages.map((m) => m.content));
				return fauxAssistantMessage("answer");
			},
		],
		({ phase, items }) => (phase === "idle" ? selected.filter((id) => items.some((item) => item.id === id)) : []),
	);
	const a = await root.submit({ type: "input", content: "A", requestId: "a" }, ctx);
	const b = await root.submit({ type: "input", content: "B", requestId: "b" }, ctx);
	selected = [b.id, a.id];
	const write = await root.submit(
		{ type: "write", entry: { kind: "test.context", model: [{ role: "user", content: "context", timestamp: 0 }] } },
		ctx,
	);
	expect(await write.wait(ctx)).toMatchObject({ status: "done", type: "write" });
	const first = await b.wait(ctx);
	expect(first).toMatchObject({ id: b.id, status: "done", requestId: "b" });
	expect(await a.wait(ctx)).toMatchObject({ id: a.id, status: "done", requestId: "a", answer: first.answer });
	expect(
		(await root.entries({ order: "ascending" }, 10, undefined, ctx)).items
			.filter(UserEntry.is)
			.map((e) => e.model?.[0]?.content),
	).toEqual(["B", "A"]);
	expect(frames).toEqual([["context", "B", "A"]]);
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toEqual([]);
	expect(faux.state.callCount).toBe(1);
});

it("不能把排队的 write 当作输入选取，失败后原生写入和输入均可正常释放", async () => {
	const preparing = gate();
	const resume = gate();
	const extension = defineExtension({
		name: "busy-write",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_request, _api, context) {
					preparing.release();
					await awaitWithContext(resume.reached, context);
					return undefined;
				},
			}),
		],
	});
	let decision: Policy = () => undefined;
	const { root, harness, faux } = await open(
		[fauxAssistantMessage("answer")],
		(...args) => decision(...args),
		extension,
	);
	const active = await root.submit({ type: "input", content: "start" }, ctx);
	await preparing.reached;
	const input = await root.submit({ type: "input", content: "pending", onAbort: "keep" }, ctx);
	const write = await root.submit({ type: "write", entry: { kind: "test.passive", model: [] } }, ctx);
	decision = () => "stop";
	resume.release();
	expect(await active.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
	decision = ({ items }) => {
		expect(items).toEqual([{ id: input.id, mode: "followUp" }]);
		return [write.id];
	};
	await expect(root.commit((tx) => root.releaseInbox(tx), ctx)).rejects.toThrow("Unknown or duplicate");
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([{ id: input.id }, { id: write.id }]);
	expect(faux.state.callCount).toBe(0);
	decision = () => undefined;
	expect(await root.commit((tx) => root.releaseInbox(tx), ctx)).toEqual([input.id]);
	const written = await write.wait(ctx);
	const result = await input.wait(ctx);
	expect(written.status).toBe("done");
	expect(result.status).toBe("done");
	expect(written.entry).toBeLessThan(result.entry!);
	expect(faux.state.callCount).toBe(1);
});

it.each(["unknown", "duplicate", "private", "idle-stop"] as const)(
	"非法选择 %s 整笔回滚，不消费、不调用模型",
	async (kind) => {
		let decision: Policy = () => [];
		const { harness, root, faux } = await open([], (...args) => decision(...args));
		const prior = await root.submit({ type: "input", content: "remain" }, ctx);
		const withdrawn = await root.submit({ type: "input", content: "removed" }, ctx);
		expect(await withdrawn.abort(ctx)).toBe("aborted");
		decision = async ({ conversationId, items }, docs) => {
			expect(items).toEqual([{ id: prior.id, mode: "followUp" }]);
			const state = await docs.doc(controls, conversationId);
			state.revision++;
			if (kind === "private") await docs.doc(InboxDoc, conversationId);
			if (kind === "idle-stop") return "stop";
			return [prior.id, kind === "duplicate" ? prior.id : withdrawn.id];
		};
		const release = root.commit((tx) => root.releaseInbox(tx), ctx);
		await expect(release).rejects.toThrow(/Unknown or duplicate|Invalid inbox decision|host document/);
		expect(await harness.snapshot(controls, root.id, ctx)).toBeUndefined();
		expect(await prior.status(ctx)).toMatchObject({ status: "queued" });
		expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([{ id: prior.id }]);
		expect((await root.entries({}, 10, undefined, ctx)).items).toEqual([]);
		expect(faux.state.callCount).toBe(0);
	},
);
