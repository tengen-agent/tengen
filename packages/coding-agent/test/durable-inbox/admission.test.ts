import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, defineDocFamily, type Tx, UserEntry } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { gate, memorySession } from "./memory-session.js";

it("等待方断连后重提只执行一次；Pi 原生 requestId 即使正文不同也返回原提交", async () => {
	const started = gate();
	const finish = gate();
	const { root, storage, faux } = await memorySession([
		async () => {
			started.release();
			await finish.reached;
			return fauxAssistantMessage("answer");
		},
	]);
	const draft = { type: "input", content: "question", requestId: "request-1" } as const;
	const first = await root.submit(draft, context);
	try {
		await started.reached;
		const client = withCancel(context);
		const pending = first.wait(client.context);
		client.cancel(new Error("disconnected"));
		await expect(pending).rejects.toThrow("disconnected");
		const retry = await root.submit(draft, context);
		expect(retry.id).toBe(first.id);
		expect(await retry.status(context)).toMatchObject({ status: "placed" });
	} finally {
		finish.release();
	}
	const settled = await first.wait(context);
	expect(settled.status).toBe("done");
	const changed = await root.submit({ ...draft, content: "different" }, context);
	expect(await changed.wait(context)).toEqual(settled);
	await root.waitForIdle(context);
	expect((await storage.scanSubmissions({ conversationId: root.id }, 2, undefined, context)).items).toEqual([settled]);
	const history = await root.entries({}, 10, undefined, context);
	expect(history.items.filter(UserEntry.is).map((entry) => entry.model?.[0]?.content)).toEqual([draft.content]);
	expect(faux.state.callCount).toBe(1);
});

// 只存摘要；requestId 到 Submission 的映射仍由 Pi 持有。实验输入限定为纯文本。
const receipt = defineDocFamily<{ digest: string }, null>({
	kind: "tengen.test.request",
	family: true,
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ digest: "" }),
	checkpointWhen: () => false,
});

async function admitText(tx: Tx, root: Conversation, requestId: string, content: string) {
	const digest = createHash("sha256").update(content).digest("hex");
	const prior = await tx.submissionByRequest(root.id, requestId);
	const record = await tx.doc(receipt, root.id, requestId, null);
	if (prior) {
		if (record.digest !== digest) throw new Error("request conflict");
		return prior.id;
	}
	const id = await root.admit(tx, { type: "input", requestId, content });
	record.digest = digest;
	return id;
}

it("admit 与请求摘要同事务回滚；并发同键异文拒绝，同键同文取回唯一回执", async () => {
	const { harness, root, storage, faux } = await memorySession([fauxAssistantMessage("accepted")]);
	const key = "request-2";
	await expect(
		root.commit(async (tx) => {
			await admitText(tx, root, key, "rolled back");
			throw new Error("rollback admission");
		}, context),
	).rejects.toThrow("rollback admission");
	expect(await harness.snapshot(receipt, root.id, key, context)).toBeUndefined();
	expect(await storage.submissionByRequest(root.id, key, context)).toBeUndefined();
	expect((await root.entries({}, 1, undefined, context)).items).toEqual([]);
	const admit = (text: string) => root.commit((tx) => admitText(tx, root, key, text), context);
	const [id, , retry] = await Promise.all([
		admit("first"),
		expect(admit("second")).rejects.toThrow("request conflict"),
		admit("first"),
	]);
	expect(retry).toBe(id);
	const submitted = await harness.submission(id, context);
	expect(await submitted?.wait(context)).toMatchObject({ id, status: "done" });
	await root.waitForIdle(context);
	expect(await harness.snapshot(receipt, root.id, key, context)).toEqual({
		digest: createHash("sha256").update("first").digest("hex"),
	});
	expect((await storage.scanSubmissions({}, 2, undefined, context)).items.map((entry) => entry.id)).toEqual([id]);
	expect(faux.state.callCount).toBe(1);
});
