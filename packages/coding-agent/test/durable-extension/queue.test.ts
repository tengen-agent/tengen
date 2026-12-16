import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	CompactionTask,
	defineExtension,
	hook,
	InboxDoc,
	ReadAfterWrite,
	UserEntry,
} from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { gate } from "../durable-inbox/memory-session.js";
import { controls, open, policy } from "./policy.js";

it("SQLite 重开仍暂停：保存原 ID 的排序、撤回和新提交去重，恢复后按原 ID 逐项结算", async () => {
	const directory = await mkdtemp(join(import.meta.dirname, ".queue-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const first = await open([], policy(), undefined, directory);
	await first.root.commit(async (tx) => {
		const state = await tx.doc(controls, first.root.id);
		state.paused = true;
		state.revision++;
	}, ctx);
	const a = await first.root.submit({ type: "input", content: "Alpha", requestId: "a" }, ctx);
	const b = await first.root.submit({ type: "input", content: "Beta", requestId: "b" }, ctx);
	const c = await first.root.submit({ type: "input", content: "Remove" }, ctx);
	await first.root.commit(async (tx) => {
		const state = await tx.doc(controls, first.root.id);
		state.order = [b.id, c.id, a.id];
		state.revision++;
		expect(await first.root.releaseInbox(tx)).toEqual([]);
	}, ctx);
	expect(await c.abort(ctx)).toBe("aborted");
	expect((await first.harness.snapshot(InboxDoc, first.root.id, ctx))?.items.map((item) => item.id)).toEqual([
		a.id,
		b.id,
	]);
	await first.harness.close(ctx);
	expect(first.faux.state.callCount).toBe(0);
	const { harness, root, faux } = await open(
		[fauxAssistantMessage("B answered"), fauxAssistantMessage("A answered")],
		policy(),
		undefined,
		directory,
	);
	await root.waitForIdle(ctx);
	expect((await root.submit({ type: "input", requestId: "b", content: "Beta" }, ctx)).id).toBe(b.id);
	expect(await harness.snapshot(controls, root.id, ctx)).toEqual({
		revision: 2,
		paused: true,
		order: [b.id, c.id, a.id],
	});
	expect((await root.entries({}, 10, undefined, ctx)).items).toEqual([]);
	expect(faux.state.callCount).toBe(0);
	const resume = (rollback: boolean) =>
		root.commit(async (tx) => {
			const state = await tx.doc(controls, root.id);
			state.paused = false;
			state.revision++;
			const released = await root.releaseInbox(tx);
			if (rollback) throw new Error("rollback release");
			return released;
		}, ctx);
	await expect(resume(true)).rejects.toThrow("rollback release");
	expect(await harness.snapshot(controls, root.id, ctx)).toMatchObject({ paused: true, revision: 2 });
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items.map((item) => item.id)).toEqual([a.id, b.id]);
	expect(await resume(false)).toEqual([b.id]);
	await root.waitForIdle(ctx);
	const receipt = async (id: typeof b.id) => (await harness.submission(id, ctx))?.status(ctx);
	const beta = await receipt(b.id);
	const alpha = await receipt(a.id);
	expect(beta).toMatchObject({ requestId: "b", status: "done" });
	expect(alpha).toMatchObject({ requestId: "a", status: "done" });
	expect(alpha?.answer).not.toBe(beta?.answer);
	expect(await receipt(c.id)).toMatchObject({ status: "unanswered", reason: "aborted" });
	const users = (await root.entries({ order: "ascending" }, 20, undefined, ctx)).items.filter(UserEntry.is);
	expect(users.map((e) => [e.id, e.model?.[0]?.content])).toEqual([
		[beta?.entry, "Beta"],
		[alpha?.entry, "Alpha"],
	]);
	expect(await root.commit((tx) => root.releaseInbox(tx), ctx)).toEqual([]);
	expect(faux.state.callCount).toBe(2);
});

it.each(["idle", "busy"] as const)(
	"%s 慢压缩作为可排序屏障：steer 与 followUp 不能越过，真实摘要提交后依次释放",
	async (phase) => {
		const requestStarted = gate();
		const finishRequest = gate();
		const summarizing = gate();
		const finish = gate();
		const frames: unknown[][] = [];
		const extension = defineExtension({
			name: "slow-summary",
			hooks: [
				hook(CompactionTask, {
					async beforeCompact(_range, _api, context) {
						summarizing.release();
						await awaitWithContext(finish.reached, context);
						return { kind: "summary", summary: "seed summary" };
					},
				}),
			],
		});
		const { root, harness, faux } = await open(
			["seed answer", "recent answer", "B answered", "A answered"].map((text) => async (request) => {
				frames.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
				if (text === "recent answer") {
					requestStarted.release();
					await finishRequest.reached;
				}
				return fauxAssistantMessage(text);
			}),
			policy(),
			extension,
		);
		expect((await (await root.submit({ type: "input", content: "seed" }, ctx)).wait(ctx)).status).toBe("done");
		const current = await root.submit({ type: "input", content: "recent" }, ctx);
		await requestStarted.reached;
		if (phase === "idle") {
			finishRequest.release();
			expect((await current.wait(ctx)).status).toBe("done");
		}
		await root.commit(async (tx) => {
			const state = await tx.doc(controls, root.id);
			state.order = ["compact"];
			state.revision++;
		}, ctx);
		const id = await root.compact("summarize seed", ctx);
		const task = harness.waitForTask(id, ctx);
		await Promise.race([
			summarizing.reached,
			task.then(() => {
				throw new Error("Missing compaction");
			}),
		]);
		const a = await root.submit({ type: "input", content: "A", whenBusy: "followUp" }, ctx);
		const b = await root.submit({ type: "input", content: "B", whenBusy: "steer" }, ctx);
		try {
			expect(
				await root.commit(async (tx) => {
					const state = await tx.doc(controls, root.id);
					state.order = ["compact", b.id, a.id];
					state.revision++;
					return root.releaseInbox(tx);
				}, ctx),
			).toEqual([]);
			expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([
				{ id: a.id, mode: "followUp" },
				{ id: b.id, mode: "steer" },
			]);
			finishRequest.release();
			expect((await current.wait(ctx)).status).toBe("done");
			expect((await a.status(ctx)).status).toBe("queued");
			expect((await b.status(ctx)).status).toBe("queued");
			expect(faux.state.callCount).toBe(2);
		} finally {
			finishRequest.release();
			finish.release();
		}
		const { outcome } = (await task).state;
		if (outcome.status !== "completed" || !outcome.result.submissionId) throw new Error("Missing summary submission");
		const summary = await (await harness.submission(outcome.result.submissionId, ctx))?.wait(ctx);
		expect(summary).toMatchObject({ type: "write", status: "done" });
		expect((await a.status(ctx)).status).toBe("queued");
		expect((await b.status(ctx)).status).toBe("queued");
		expect(faux.state.callCount).toBe(2);
		const released = await root.commit(async (tx) => {
			const receipt = await tx.submission(outcome.result.submissionId!);
			if (receipt?.status !== "done" || receipt.type !== "write") throw new Error("Summary not placed");
			const state = await tx.doc(controls, root.id);
			state.order = [b.id, a.id];
			state.revision++;
			return root.releaseInbox(tx);
		}, ctx);
		expect(released).toEqual([b.id]);
		expect((await b.wait(ctx)).status).toBe("done");
		expect((await a.wait(ctx)).status).toBe("done");
		await root.waitForIdle(ctx);
		const history = (await root.entries({ order: "ascending" }, 24, undefined, ctx)).items;
		expect(history.filter(CompactionEntry.is)).toMatchObject([{ id: summary?.entry }]);
		expect(history.filter(UserEntry.is).map((e) => e.model?.[0]?.content)).toEqual(["seed", "recent", "B", "A"]);
		expect(frames[2]).toContainEqual([{ type: "text", text: expect.stringContaining("seed summary") }]);
		expect(frames[2]).not.toContain("A");
		expect(frames[2].at(-1)).toBe("B");
		expect(frames[3].at(-1)).toBe("A");
		expect(faux.state.callCount).toBe(4);
	},
);

it("释放只允许已启用策略、本 Session 且无表写入的事务", async () => {
	const a = await open([], undefined);
	const b = await open([], policy());
	await expect(a.root.commit((tx) => a.root.releaseInbox(tx), ctx)).rejects.toThrow("requires inboxPolicy");
	await expect(a.root.commit((tx) => b.root.releaseInbox(tx), ctx)).rejects.toThrow("another Session");
	await expect(
		b.root.commit(async (tx) => {
			await tx.appendEntry(b.root.id, { kind: "test.display" });
			await b.root.releaseInbox(tx);
		}, ctx),
	).rejects.toBeInstanceOf(ReadAfterWrite);
	expect((await b.root.entries({}, 10, undefined, ctx)).items).toEqual([]);
	expect(b.faux.state.callCount).toBe(0);
});
