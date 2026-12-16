import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, InboxDoc, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { controls, type Intent, open, policy } from "../durable-extension/policy.js";
import { gate } from "./memory-session.js";

// keep 仅保留排队项，不等于暂停。恢复和每次新准入都要先在同事务检查已提交失败。
async function freezeResidualInputs(tx: Tx, root: Conversation) {
	const live = await tx.doc(LiveDoc, root.id);
	if (live.run || !live.runFailure) return;
	const inbox = await tx.doc(InboxDoc, root.id);
	if (!inbox.items.some((item) => item.mode !== "write")) return;
	const state = await tx.doc(controls, root.id);
	if (state.paused) return;
	state.paused = true;
	state.revision++;
}

it.each([false, true])("停止与模型失败重叠：保留原错误，新准入前冻结残留输入（重开=%s）", async (reopen) => {
	const directory = await mkdtemp(join(import.meta.dirname, ".failure-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const started = gate();
	const finish = gate();
	let intent: Intent | undefined;
	const answers = [fauxAssistantMessage("answer pending"), fauxAssistantMessage("answer new")];
	const first = await open(
		[
			async () => {
				started.release();
				await finish.reached;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "controlled failure" });
			},
			...answers,
		],
		policy(() => intent),
		undefined,
		directory,
	);
	const active = await first.root.submit({ type: "input", content: "original" }, ctx);
	await started.reached;
	const pending = await first.root.submit({ type: "input", content: "pending", onAbort: "keep" }, ctx);
	intent = { runId: active.id, priority: pending.id, stop: true };
	finish.release();
	expect(await active.wait(ctx)).toMatchObject({ status: "unanswered", reason: "model_error" });
	await first.root.waitForIdle(ctx);
	expect(first.faux.state.callCount).toBe(1);
	expect((await first.harness.snapshot(controls, first.root.id, ctx))?.paused).toBe(false);
	expect(await pending.status(ctx)).toMatchObject({ status: "queued" });
	if (reopen) await first.harness.close(ctx);
	const { root, harness, faux } = reopen ? await open(answers, policy(), undefined, directory) : first;
	if (reopen) await root.commit((tx) => freezeResidualInputs(tx, root), ctx);
	const next = await root.commit(async (tx) => {
		await freezeResidualInputs(tx, root);
		return root.admit(tx, { type: "input", content: "new" });
	}, ctx);
	await root.waitForIdle(ctx);
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items.map((item) => item.id)).toEqual([pending.id, next]);
	expect(await harness.snapshot(controls, root.id, ctx)).toMatchObject({ paused: true, revision: 1 });
	expect(faux.state.callCount).toBe(reopen ? 0 : 1);
	const released = await root.commit(async (tx) => {
		const state = await tx.doc(controls, root.id);
		state.paused = false;
		state.revision++;
		return root.releaseInbox(tx);
	}, ctx);
	expect(released).toEqual([pending.id]);
	harness.resume();
	await root.waitForIdle(ctx);
	for (const id of [pending.id, next])
		expect(await (await harness.submission(id, ctx))?.status(ctx)).toMatchObject({ status: "done" });
	expect(await (await harness.submission(active.id, ctx))?.status(ctx)).toMatchObject({
		status: "unanswered",
		reason: "model_error",
	});
	expect(faux.state.callCount).toBe(reopen ? 2 : 3);
});
