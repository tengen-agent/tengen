import { createHash } from "node:crypto";
import { isJsonValue } from "@earendil-works/chord/json";
import { type ConversationId, type EntryId, ToolTask, type Tx } from "@earendil-works/pi-durable";
import { controls } from "./admission.js";
import { type EffectProof, type ProductTurn, turnBinding } from "./product.js";

/** 候选效果不是提交依据。取消或失败时即使候选已写入，也不能复活旧处理器。 */
export async function committedEffects(tx: Tx, id: ConversationId, original: string) {
	const saved = await tx.doc(turnBinding, id);
	if (!saved.effects?.length) return;
	if (saved.turnId !== original) throw new Error("Stale product effects");
	const receipts: { entry: EntryId; proof: EffectProof; details: unknown }[] = [];
	const seen = new Set<number>();
	for (const proof of saved.effects) {
		const task = await tx.task(proof.task);
		if (
			!task ||
			task.kind !== ToolTask.definition.name ||
			task.owner !== proof.generation ||
			task.conversationId !== id ||
			task.state.status !== "terminal" ||
			seen.has(task.id)
		)
			throw new Error("Invalid product effect owner");
		seen.add(task.id);
		const end = task.state.outcome;
		if (end.status !== "completed") continue;
		const result = end.result;
		if (
			!result ||
			typeof result !== "object" ||
			Array.isArray(result) ||
			result.kind !== "model" ||
			typeof result.entryId !== "number"
		)
			throw new Error("Invalid product effect receipt");
		const entry = await tx.entry(result.entryId as EntryId);
		const value = entry?.model?.[0];
		if (
			entry?.conversationId !== id ||
			entry.byTaskId !== task.id ||
			value?.role !== "toolResult" ||
			value.toolCallId !== proof.callId ||
			value.toolName !== proof.toolName ||
			!isJsonValue(proof.payload)
		)
			throw new Error("Invalid product effect source");
		if (!value.isError)
			receipts.push({ entry: entry.id, proof: JSON.parse(JSON.stringify(proof)), details: value.details });
	}
	if (!receipts.length) return;
	const proofs = receipts.sort((a, b) => a.entry - b.entry).map((r) => r.proof);
	const { policy, model, snapshot } = saved;
	return async (product: ProductTurn, revision: string, turnId: string) => {
		const ref = product.reference(revision, turnId);
		if (ref.policy !== policy || ref.model !== model || ref.snapshot !== snapshot || !product.lease.restoreTools)
			throw new Error("Original product effect binding unavailable");
		product.check();
		const consumed = new Set(Object.keys((await tx.doc(controls, id)).continuations ?? {}));
		product.lease.restoreTools(
			receipts.map(({ proof, details }) => structuredClone({ ...proof, details })),
			(key) => consumed.has(createHash("sha256").update(key).digest("hex")),
		);
		(await tx.doc(turnBinding, id)).effects = proofs;
	};
}
