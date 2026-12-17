import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import {
	type EntryId,
	GenerationTask,
	ROOT_CONVERSATION_ID as root,
	type Storage,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { controls } from "./admission.js";
import { hash, identity, isKey, memo, type OperationKey, object, sourceMemo, terminal } from "./operation.js";
import type { DurableHostBinding } from "./ports.js";

function blocked(key?: OperationKey): never {
	const reason = key ? `operation_unknown:${key.operationId}` : "recovery blocked";
	throw new Error(`Unverified Durable operation: ${reason}`);
}

/** 先核实整个批次；不得在后续操作仍未查清时恢复前面的 Task。 */
export async function verifyOperation(storage: Storage, binding: DurableHostBinding, live: TaskId[]) {
	const tasks = await Promise.all(live.map((id) => storage.task(id, ctx)));
	const generation = tasks.find((t) => t?.kind === GenerationTask.definition.name);
	if (
		!generation ||
		generation.abortRequested ||
		generation.owner !== undefined ||
		generation.conversationId !== root ||
		!["waiting", "pending", "running"].includes(generation.state.status)
	)
		blocked();
	const parent = generation.state.checkpoint;
	if (
		!object(parent) ||
		parent.phase !== "tools" ||
		!Array.isArray(parent.pending) ||
		parent.pending.length ||
		typeof parent.assistant !== "number" ||
		!Array.isArray(parent.tools)
	)
		blocked();
	const ids = parent.tools;
	if (
		!ids.length ||
		new Set(ids).size !== ids.length ||
		ids.some((id) => typeof id !== "number" || !Number.isSafeInteger(id)) ||
		live.some((id) => id !== generation.id && !ids.includes(id))
	)
		blocked();
	const assistant = (await storage.entry(root, parent.assistant as EntryId, ctx))?.entry;
	const message = assistant?.model?.[0];
	if (assistant?.byTaskId !== generation.id || message?.role !== "assistant") blocked();
	const calls = message.content.filter((c) => c.type === "toolCall");
	if (calls.length !== ids.length || new Set(calls.map((c) => c.id)).size !== calls.length) blocked();
	const link = await storage.findDocument(
		{ scope: { kind: "conversation", conversationId: root }, kind: controls.definition.kind },
		"current",
		ctx,
	);
	const state = link && (await storage.document(link.id, "current", ctx))?.value;
	const keys = state?.operations ?? (state?.operation ? [state.operation] : []);
	if (!Array.isArray(keys) || !keys.every(isKey) || new Set(keys.map((k) => k.taskId)).size !== keys.length) blocked();
	const parked = [];
	const projections = [];
	for (const [index, call] of calls.entries()) {
		const task = await storage.task(ids[index] as TaskId, ctx);
		if (
			!task ||
			task.kind !== ToolTask.definition.name ||
			task.abortRequested ||
			task.owner !== generation.id ||
			task.conversationId !== root ||
			(task.state.status !== "terminal") !== live.includes(task.id)
		)
			blocked();
		const input = task.input;
		if (
			!object(input) ||
			input.kind !== "model" ||
			input.assistant !== parent.assistant ||
			input.callId !== call.id ||
			!isJsonValue(call.arguments)
		)
			blocked();
		const host = binding.operations;
		const tool = host?.tools.find((t) => t.name === call.name);
		const issued = keys.find((key) => key.taskId === String(task.id));
		if (task.state.status === "terminal") {
			const outcome = task.state.outcome;
			if (
				outcome.status !== "completed" ||
				!object(outcome.result) ||
				outcome.result.kind !== "model" ||
				typeof outcome.result.entryId !== "number"
			)
				blocked();
			const entry = (await storage.entry(root, outcome.result.entryId as EntryId, ctx))?.entry;
			const value = entry?.model?.[0];
			if (
				entry?.byTaskId !== task.id ||
				value?.role !== "toolResult" ||
				value.toolCallId !== call.id ||
				value.toolName !== call.name
			)
				blocked();
			if (
				!issued &&
				tool &&
				value.isError &&
				object(value.details) &&
				value.details.notIssued === true &&
				value.details.source === identity(binding, task.id, call.id, tool.target, call.arguments).operationId
			)
				continue;
			// 已结算的普通工具只交付已提交 Entry；不能因此让未结算的普通工具重入。
			if (
				!issued &&
				value.isError &&
				object(entry.data) &&
				Array.isArray(entry.data.diagnostics) &&
				entry.data.diagnostics.some((d) => object(d) && d.code === "blocked")
			)
				continue;
			if (!issued && !tool && binding.product?.restore && !(object(value.details) && "operationId" in value.details))
				continue;
			if (!tool || !host || !issued) blocked();
			// Pi 会转换参数类型。用原始调用定位身份，但核对发出时已授权的最终摘要。
			const expected = identity(binding, task.id, call.id, tool.target, call.arguments);
			if (
				issued.operationId !== expected.operationId ||
				issued.target !== tool.target ||
				issued.callId !== call.id ||
				!object(value.details) ||
				value.details.operationId !== expected.operationId ||
				value.details.resource !== hash(tool.target) ||
				value.details.digest !== issued.digest
			)
				blocked();
			const receipt = await host.get(issued).catch(() => blocked(issued));
			if (
				!terminal(issued, receipt) ||
				receipt.status !== value.details.status ||
				value.isError !== (receipt.status !== "succeeded") ||
				(tool.plugin
					? value.details.receipt !== hash(JSON.stringify([receipt.status, receipt.output])) ||
						value.details.projection !== hash(JSON.stringify(value.content))
					: !isDeepStrictEqual(value.content, [{ type: "text", text: receipt.output ?? receipt.status }]))
			)
				blocked(issued);
			continue;
		}
		const checkpoint = task.state.checkpoint;
		if (
			!host ||
			!tool ||
			generation.state.status !== "waiting" ||
			!generation.state.on.includes(task.id) ||
			!["pending", "running", "sleeping"].includes(task.state.status) ||
			!object(checkpoint) ||
			(checkpoint.phase !== "execute" && checkpoint.phase !== "parked") ||
			checkpoint.replay !== "safe" ||
			!isJsonValue(checkpoint.arguments)
		)
			blocked();
		const source = identity(binding, task.id, input.callId, tool.target, checkpoint.arguments);
		if (
			!issued ||
			!isDeepStrictEqual(task.memos?.[memo], issued) ||
			issued.operationId !== source.operationId ||
			issued.callId !== source.callId ||
			issued.target !== source.target ||
			(tool.plugin ? task.memos?.[sourceMemo] !== source.digest : issued.digest !== source.digest)
		)
			blocked();
		if (tool.plugin) projections.push({ taskId: task.id, name: call.name, callId: call.id });
		const key = issued;
		const result = await host.get(key).catch(() => blocked(key));
		if (task.state.status === "sleeping" && checkpoint.phase === "parked" && host.wait) {
			if (result.operationId !== key.operationId || (!terminal(key, result) && result.status !== "running"))
				blocked(key);
			parked.push({ key, taskId: task.id, completed: terminal(key, result) });
		} else if (!terminal(key, result)) blocked(key);
	}
	return { generation: generation.id, parked, projections };
}
