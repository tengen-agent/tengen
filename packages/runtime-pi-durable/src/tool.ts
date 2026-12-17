import { createRegistry, defineExtension, defineTool, type EntryRecord, type TaskId } from "@earendil-works/pi-durable";
import type { SessionEvents } from "./events.js";
import type { DurableHostBinding } from "./ports.js";

export function readRegistry(
	{ read, sessionId }: DurableHostBinding,
	events: SessionEvents,
	active: () => string | undefined,
) {
	const registry = createRegistry();
	const pending = new Map<
		TaskId,
		{ startedAt: number; phases: { label: string; atMs: number }[]; toolCallId: string }
	>();
	registry.install(
		defineExtension({
			name: "tengen",
			tools: [
				defineTool({
					name: read.name,
					description: read.description,
					parameters: read.inputSchema,
					replay: "unsafe",
					executionMode: read.supportsParallelToolCalls ? "parallel" : "sequential",
					async execute(args, api, context) {
						const turnId = active();
						const signal = context.abortSignal;
						const toolCallId = api.callId;
						const toolName = read.name;
						const startedAt = Date.now();
						const phases: { label: string; atMs: number }[] = [];
						pending.set(api.taskId, { startedAt, phases, toolCallId });
						events.emit({ type: "tool.start", toolName, toolCallId, startedAt, args: structuredClone(args) });
						const run = async () => {
							if (!turnId || !signal || !args || typeof args !== "object" || Array.isArray(args))
								throw new Error("Missing read binding");
							signal.throwIfAborted();
							const values = Object.fromEntries(Object.entries(args));
							const result = await read.execute({
								sessionId,
								turnId,
								toolCallId,
								input: read.validateInput?.(values) ?? values,
								signal,
								onUpdate: (partialResult) =>
									events.emit({ type: "tool.update", toolName, toolCallId, partialResult }),
								reportPhase(label) {
									const atMs = Date.now() - startedAt;
									phases.push({ label, atMs });
									events.emit({ type: "tool.phase", toolName, toolCallId, label, atMs });
								},
							});
							signal.throwIfAborted();
							return { output: [...result.content], isError: result.isError ?? false };
						};
						const result = await run().catch(() => ({
							output: [
								{ type: "text" as const, text: signal?.aborted ? "read_cancelled" : "managed_read_failed" },
							],
							isError: true,
						}));
						return result;
					},
				}),
			],
		}),
	);
	// 输出可能因存储拒绝而永远不会成为结果。按真实 Task 关联，而非按调用完成次序记账。
	function committed(entry: EntryRecord) {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || !entry.byTaskId) return;
		const timing = pending.get(entry.byTaskId);
		if (!timing) return;
		pending.delete(entry.byTaskId);
		if (timing.toolCallId !== message.toolCallId) throw new Error("Durable tool identity mismatch");
		events.emit({
			type: "tool.end",
			...timing,
			toolName: message.toolName,
			isError: message.isError,
			durationMs: Date.now() - timing.startedAt,
			result: { content: message.content },
		});
	}
	return { registry, committed, clear: () => pending.clear() };
}
