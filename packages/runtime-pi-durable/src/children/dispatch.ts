import { type ConversationId, configure, type Extension, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { check, type DurableChildPolicy, key, type Link, proof, type Request, type Round } from "./contracts.js";
import { json, limits, view } from "./projection.js";
import type { childRound } from "./round.js";
import type { ChildRoutes } from "./routes.js";

const canonical = (value: string) => value.normalize("NFKC").trim().toLowerCase();
function grants(
	tasks: NonNullable<Request["tasks"]>,
	taskId: TaskId,
	policy: DurableChildPolicy,
	records: Round[],
	routes?: ChildRoutes,
) {
	const names = new Set(records.flatMap((r) => (r.input.name ? [canonical(r.input.name)] : [])));
	const plans: Link[] = [];
	for (const [index, task] of tasks.entries()) {
		const role = policy.roles.find((r) => r.type === task.type);
		if (!role || (task.name && names.has(canonical(task.name)))) return;
		if (task.name) names.add(canonical(task.name));
		const specified = task.model ?? role.default_model ?? "parent";
		const choice = role.models?.find((c) => c.model === specified);
		if ((role.models && !choice) || (!choice && specified !== "parent")) return;
		const level = task.thinking_level ?? choice?.default_level;
		if (level && !choice?.levels.includes(level)) return;
		const selection = routes?.selection(specified, level);
		if (!selection && (routes || task.model || level)) return;
		const link: Link = {
			...task,
			...selection,
			tools: [...role.tools],
			index,
			revision: policy.revision,
			parent: taskId,
			...(tasks.length > 1 && { batch: tasks.length }),
		};
		if (!check(policy, link)) return;
		plans.push(link);
	}
	return plans;
}
function conflict(policy: DurableChildPolicy, active: Link[], candidates: Link[]) {
	const writes = (grant: Link) => policy.roles.some((r) => r.type === grant.type && r.writable);
	const locked = active.filter(writes);
	for (const candidate of candidates.filter(writes)) {
		const scope = candidate.scope && `${canonical(candidate.scope)}/`;
		for (const current of locked) {
			if (!current.scope || !scope) return true;
			const other = `${canonical(current.scope)}/`;
			if (scope.startsWith(other) || other.startsWith(scope)) return true;
		}
		locked.push(candidate);
	}
	return false;
}
type Assignment = { child: ConversationId; id: TaskId; input: Link };
function accepted(
	items: Assignment[],
	position: number,
	policy: DurableChildPolicy,
	previous?: Awaited<ReturnType<typeof view>>,
) {
	const rows = items.map(({ child, input }, i) => ({
		id: key(child),
		type: input.type,
		name: input.name,
		summary: input.summary,
		model: input.model,
		thinking_level: input.thinking_level,
		status: position + i >= policy.maxConcurrent || previous?.status === "running" ? "queued" : "pending",
		result_count: previous?.result_count ?? 0,
		queued_count:
			position + i >= policy.maxConcurrent || previous?.status === "running" ? (previous?.queued_count ?? 0) + 1 : 0,
		...(input.batch && { batch_id: `child-batch:${input.parent}` }),
		...(input.origin && { mode: input.mode }),
	}));
	return {
		...json(items[0].input.origin ? rows[0] : rows),
		details: { children: items.map(({ input, child, id }) => proof(input, child, id)) },
	};
}
export async function dispatch(
	tx: Tx,
	records: Round[],
	args: Request,
	taskId: TaskId,
	policy: DurableChildPolicy,
	round: ReturnType<typeof childRound>,
	local: Extension,
	routes?: ChildRoutes,
) {
	const { action, tasks } = args;
	const own = records.filter((r) => r.input.parent === taskId);
	if (own.length) return accepted(own, 0, policy);
	const count = action === "dispatch" ? tasks?.length : action === "append" && args.prompt ? 1 : 0;
	if (!count) return json("INVALID_ARGUMENT", true);
	const live = records.filter((r) => r.state.status !== "terminal");
	const { active_count, available_slots, available_queue_slots } = limits(policy, records);
	const occupied = action === "append" && live.some((r) => key(r.child) === args.id);
	if (count > (occupied ? 0 : available_slots) + available_queue_slots) return json("QUEUE_FULL", true);
	const options = { ownership: { kind: "conversation" }, background: true } as const;
	if (action === "append" && args.prompt) {
		const selected = records.filter((r) => key(r.child) === args.id);
		const first = selected[0];
		if (!first || !check(policy, first.input)) return json("CHILD_UNAVAILABLE", true);
		const previous = await view(tx, selected);
		const { batch: _, ...original } = first.input;
		const input: Link = {
			...original,
			summary: args.summary ?? previous.summary,
			prompt: args.prompt,
			origin: first.id,
			...(occupied && { after: selected.at(-1)!.id }),
			parent: taskId,
			mode: args.mode ?? "queue",
		};
		if (
			conflict(
				policy,
				live.filter((r) => r.child !== first.child).map((r) => r.input),
				[input],
			)
		)
			return json("CHILD_DENIED", true);
		const id = await tx.createTask(round, input, options);
		return accepted([{ id, input, child: first.child }], active_count, policy, previous);
	}
	const plans = tasks && grants(tasks, taskId, policy, records, routes);
	if (
		!plans ||
		conflict(
			policy,
			live.map((r) => r.input),
			plans,
		)
	)
		return json("CHILD_DENIED", true);
	const assignments: Assignment[] = [];
	for (const input of plans) {
		const id = await tx.createTask(round, input, options);
		const { id: child } = await tx.createConversation({ ownership: { kind: "task", taskId: id } });
		const role = policy.roles.find((r) => r.type === input.type)!;
		const tools = local.tools?.filter((tool) => input.tools.includes(tool.name)) ?? [];
		const info = JSON.stringify({ id: key(child), type: input.type, write_scope: input.scope, todos: input.todos })
			.replaceAll("<", "\\u003c")
			.replaceAll(">", "\\u003e");
		await configure(tx, child, {
			extensions: [local],
			tools,
			modelTools: tools,
			compaction: { enabled: false },
			instructions: `${role.instructions}\n<tengen_child>${info}</tengen_child>`,
		});
		assignments.push({ child, id, input });
	}
	// 只确认本次派发；最终回复由后台轮的 Submission 回执确认。
	return accepted(assignments, active_count, policy);
}
