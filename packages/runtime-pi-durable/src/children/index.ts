import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	type Extension,
	type Harness,
	type Registry,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
	check,
	childParameters,
	type DurableChildPolicy,
	grantOf,
	key,
	master,
	type Request,
	rounds,
} from "./contracts.js";
import { dispatch } from "./dispatch.js";
import { json, limits, result, view } from "./projection.js";
import { childRound } from "./round.js";
import type { ChildRoutes } from "./routes.js";

export { childParameters, type DurableChildPolicy } from "./contracts.js";
export { preflightChildren } from "./preflight.js";
export { ChildRoutes } from "./routes.js";

function childTools(policy: DurableChildPolicy) {
	return defineExtension({
		name: "tengen.child.tools",
		tools: policy.tools?.map(({ name, description, inputSchema }) =>
			defineTool({
				name,
				description,
				parameters: inputSchema,
				replay: "unsafe",
				callers: ["model"],
				async execute(args, api, context) {
					const denied = { ...json("CHILD_TOOL_DENIED", true), control: { terminate: true } };
					const signal =
						policy.revoked && context.abortSignal
							? AbortSignal.any([policy.revoked, context.abortSignal])
							: context.abortSignal;
					if (
						!signal ||
						api.conversationId === ROOT_CONVERSATION_ID ||
						!args ||
						typeof args !== "object" ||
						Array.isArray(args)
					)
						return denied;
					const round = await api.commit(
						async (tx) =>
							(await rounds(tx)).find(
								(r) =>
									r.child === api.conversationId &&
									r.state.checkpoint?.phase === "receipt" &&
									!r.abortRequested,
							),
						context,
					);
					if (!round || !round.input.tools.includes(name) || !check(policy, round.input)) return denied;
					const id = key(api.conversationId);
					try {
						const tool = policy.bindTool?.({ id, ...grantOf(round.input) }, name);
						if (tool?.name !== name) return denied;
						const raw = Object.fromEntries(Object.entries(args));
						const input = tool.validateInput?.(raw) ?? raw;
						if (!check(policy, round.input)) return denied;
						signal.throwIfAborted();
						const reply = await tool.execute({
							sessionId: id,
							turnId: `child:${round.id}`,
							toolCallId: api.callId,
							input,
							signal,
						});
						if (signal.aborted || !check(policy, round.input)) return denied;
						return { output: [...reply.content], isError: reply.isError ?? false };
					} catch {
						return json(signal.aborted ? "CHILD_CANCELLED" : "CHILD_TOOL_FAILED", true);
					}
				},
			}),
		),
	});
}

const fields = {
	dispatch: ["tasks"],
	append: ["id", "prompt", "summary", "mode"],
	result: ["id", "round", "offset", "limit"],
	list: [],
	list_types: [],
	capacity: [],
	stop: ["ids"],
} satisfies Record<Request["action"], string[]>;

/** 在所有根工具注册后调用，返回根的 settings.extensions；子工具只能由独立的子会话选择。 */
export function installChildren(
	registry: Registry,
	policy: DurableChildPolicy,
	harness?: () => Harness,
	routes?: ChildRoutes,
): readonly Extension[] {
	if (
		!policy.revision ||
		!Number.isSafeInteger(policy.maxConcurrent) ||
		policy.maxConcurrent < 1 ||
		!Number.isSafeInteger(policy.maxQueued) ||
		policy.maxQueued < 0 ||
		new Set(policy.roles.map((role) => role.type)).size !== policy.roles.length ||
		policy.tools?.some((t) => t.name === master)
	)
		throw new Error("Invalid child policy");
	const local = childTools(policy);
	const round = childRound(policy, routes);
	registry.install(
		defineExtension({
			name: "tengen.children",
			tasks: [round],
			tools: [
				defineTool({
					name: master,
					parameters: childParameters,
					callers: ["model"],
					replay: "safe",
					executionMode: "parallel",
					description: `Private child tasks. Max concurrent: ${policy.maxConcurrent}; max queued: ${policy.maxQueued}; batch: 8. Dispatch asynchronously; completion is reported automatically. Use list_types for roles, append for a follow-up and result for successful replies.`,
					async execute(args, api, context) {
						const { action, id, ids } = args;
						const allowed: string[] = fields[action];
						if (
							api.conversationId !== ROOT_CONVERSATION_ID ||
							Object.keys(args).some(
								(field) => field !== "description" && field !== "action" && !allowed.includes(field),
							)
						)
							return json("INVALID_ARGUMENT", true);
						if (action === "list_types")
							return json(
								policy.roles.map(({ type, tools, models, default_model, todo }) => ({
									type,
									tools,
									models,
									default_model,
									capabilities: { todo: !!todo },
								})),
							);
						if (action === "stop" && ids && harness) return json(await stopChildren(harness(), ids));
						const { taskId } = api;
						return api.commit(async (tx) => {
							const records = await rounds(tx);
							if (action === "capacity") return json(limits(policy, records));
							const selected = records.filter((r) => key(r.child) === id);
							if (action === "result")
								return selected.length ? result(args, await view(tx, selected)) : json("NOT_FOUND", true);
							if (action === "list") {
								const rows = [];
								for (const child of new Set(records.map((r) => r.child))) {
									const {
										bodies: _,
										current: __,
										merged: ___,
										...row
									} = await view(
										tx,
										records.filter((r) => r.child === child),
									);
									rows.push(row);
								}
								return json(rows);
							}
							return dispatch(tx, records, args, taskId, policy, round, local, routes);
						}, context);
					},
				}),
			],
		}),
	);
	const roots = registry.snapshot().installed();
	registry.install(local);
	return roots;
}

export async function stopChildren(harness: Harness, ids: readonly string[]) {
	const root = await harness.root(ctx);
	const targets = await root.commit(async (tx) => (await rounds(tx)).filter((r) => ids.includes(key(r.child))), ctx);
	// 先标记排队轮，避免取消活动轮释放名额时启动下一轮。
	for (const target of targets.reverse())
		if (target.state.status !== "terminal") await harness.abortTask(target.id, ctx);
	await Promise.all(targets.filter((r) => r.state.status !== "terminal").map((r) => harness.waitForTask(r.id, ctx)));
	return [...new Set(ids)].map((id) => {
		const matches = targets.filter((r) => key(r.child) === id);
		return matches.length
			? { id, already_terminal: matches.every((r) => r.state.status === "terminal") }
			: { id, error: "NOT_FOUND" };
	});
}
