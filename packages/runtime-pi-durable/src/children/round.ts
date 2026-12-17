import {
	AssistantEntry,
	type ConversationId,
	defineTask,
	GenerationTask,
	LiveDoc,
	type SubmissionId,
	SubmissionSettled,
	type TaskId,
} from "@earendil-works/pi-durable";
import { check, type DurableChildPolicy, type Link, rounds, taskName } from "./contracts.js";
import type { ChildRoutes } from "./routes.js";

type Checkpoint =
	| { phase: "admit" }
	| { phase: "bind"; child: ConversationId }
	| { phase: "receipt"; submission: SubmissionId; child: ConversationId };
const signal = "child-settled";
export const requestId = (id: TaskId) => `child:${id}`;

function fail(message: string) {
	return { status: "terminal", outcome: { status: "failed", error: { message } } } as const;
}

export function childRound(policy: DurableChildPolicy, routes?: ChildRoutes) {
	return defineTask<Link, Checkpoint, SubmissionId>({
		name: taskName,
		version: 2,
		initial: () => ({ phase: "admit" }),
		phases: {
			async admit(task, runtime, context) {
				const { input, id } = task;
				let childId: ConversationId | undefined;
				await runtime.commit(async (tx) => {
					childId = (await rounds(tx)).find((r) => r.id === id)?.child;
					return undefined;
				}, context);
				if (!childId) throw new Error("Missing child conversation");
				const child = await runtime.conversation(childId, context);
				await runtime.commit(async (tx) => {
					if (!child) return fail("CHILD_LINK_MISSING");
					const records = await rounds(tx);
					if (input.after !== undefined) {
						const previous = records.find((r) => r.id === input.after && r.child === child.id);
						if (!previous) return fail("CHILD_LINK_MISSING");
						if (previous.state.status === "terminal" && previous.state.outcome.status !== "completed")
							return { status: "terminal", outcome: { status: "aborted" } };
					}
					const prior = records.filter((r) => r.id < id && r.state.status !== "terminal");
					const same = prior.filter((r) => r.child === child.id);
					const content = input.prompt,
						immediate = input.mode === "immediate";
					// 未到可确认的工具检查点则按普通追加等待，不抢占已发出的模型请求。
					const steer =
						immediate &&
						same.length === 1 &&
						same[0].state.checkpoint?.phase === "receipt" &&
						!same[0].abortRequested &&
						(await tx.doc(LiveDoc, child.id)).tools?.some((t) => t.status === "running");
					const previousSlots = new Set(prior.map((r) => r.child)).size;
					const blocking = steer ? [] : same.length ? same : previousSlots >= policy.maxConcurrent ? prior : [];
					if (blocking.length)
						return {
							status: "waiting",
							on: blocking.map((r) => r.id),
							policy: "any",
							checkpoint: { phase: "admit" },
						};
					if (!check(policy, input)) return fail("CHILD_REVOKED");
					if (!steer) return { status: "running", checkpoint: { phase: "bind", child: child.id } };
					// 已发请求的追加沿用当前子轮的绑定。
					const submission = await child.admit(tx, {
						type: "input",
						content,
						requestId: requestId(id),
						whenBusy: "steer",
						whenIdle: "reject",
						notify: { taskId: id, key: signal },
					});
					return {
						status: "sleeping",
						signals: [SubmissionSettled.key(signal)],
						checkpoint: { phase: "receipt", submission, child: child.id },
					};
				}, context);
			},
			async bind(task, runtime, context) {
				const { id, input } = task;
				const child = await runtime.conversation(task.state.checkpoint.child, context);
				if (!child || !check(policy, input)) return runtime.commit(() => fail("CHILD_UNAVAILABLE"), context);
				// 凭证取用可能等待宿主；不得持有提交锁或阻塞父会话。
				let install: Awaited<ReturnType<ChildRoutes["bind"]>> | undefined;
				try {
					install = await routes?.bind(id, child.id, input, runtime.signal);
				} catch {
					return runtime.commit(() => fail("CHILD_MODEL_UNAVAILABLE"), context);
				}
				await runtime.commit(async (tx) => {
					if (!check(policy, input)) return fail("CHILD_REVOKED");
					await install?.(tx);
					const submission = await child.admit(tx, {
						type: "input",
						content: input.prompt,
						requestId: requestId(id),
						whenBusy: "reject",
						notify: { taskId: id, key: signal },
					});
					return {
						status: "sleeping",
						signals: [SubmissionSettled.key(signal)],
						checkpoint: { phase: "receipt", child: child.id, submission },
					};
				}, context);
			},
			async receipt(task, runtime, context) {
				const { child } = task.state.checkpoint;
				const handle = await runtime.conversation(child, context);
				if (!handle) throw new Error("Missing child conversation");
				// Submission 在 afterRun 之前就能结算；等待真实执行回执才交付并释放并发位。
				await handle.waitForIdle(context);
				await runtime.commit(async (tx) => {
					const record = await tx.submission(task.state.checkpoint.submission);
					if (
						record?.type !== "input" ||
						record.conversationId !== child ||
						record.notify?.taskId !== task.id ||
						record.notify.key !== signal ||
						record.requestId !== requestId(task.id)
					)
						return fail("CHILD_RECEIPT_MISSING");
					if (record.status === "unanswered" && record.reason === "aborted")
						return { status: "terminal", outcome: { status: "aborted" } };
					if (record.status !== "done") return fail("CHILD_UNANSWERED");
					const answer = await tx.entry(AssistantEntry, record.answer);
					const generation = answer?.byTaskId && (await tx.task(answer.byTaskId));
					if (
						answer?.conversationId !== child ||
						generation?.conversationId !== child ||
						generation.kind !== GenerationTask.definition.name ||
						generation.state.status !== "terminal" ||
						generation.state.outcome.status !== "completed"
					)
						return fail("CHILD_GENERATION_INCOMPLETE");
					if (!check(policy, task.input)) return fail("CHILD_REVOKED");
					return { status: "terminal", outcome: { status: "completed", result: record.id } };
				}, context);
			},
		},
		async abort(task, runtime, context) {
			// 追加轮次不拥有原会话；仅中止实际已准入的轮次，不触碰排在它之前的工作。
			if (task.state.checkpoint.phase === "receipt") {
				const child = await runtime.conversation(task.state.checkpoint.child, context);
				if (!child) throw new Error("Missing cancelled child");
				await child.abort(context);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}
