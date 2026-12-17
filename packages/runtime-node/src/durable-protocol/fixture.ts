import { createDurableIpc, createDurablePeer, type DurableApproval, type DurableTransport } from "./index.js";

export const trusted = { epoch: 2, family: "family", subject: "principal" };

/** 只替代真实进程边界后的业务；不访问会话目录、模型或外部操作。 */
export function fixture(transport: DurableTransport, mode: string) {
	let effects = 0;
	if (mode === "operations") {
		return createDurablePeer({
			...trusted,
			transport,
			role: "host",
			peer: "worker",
			authorizeReplay: (method, params, context) =>
				method === "operation.start" &&
				"target" in params &&
				params.target === "target" &&
				context.subject === trusted.subject,
			handlers: {
				"operation.start": ({ operationId, target }, context) => {
					if (target === "disconnect") {
						transport.close();
						return { operationId, status: "unknown" };
					}
					if (target === "wrong") return { operationId: "other", status: "succeeded" };
					if (target === "throw") throw new Error("sensitive handler marker");
					effects++;
					return {
						operationId,
						status: "accepted",
						output: [context.family, context.subject, context.epoch, context.executionId].join(":"),
					};
				},
				"operation.get": ({ operationId }) => ({ operationId, status: "succeeded", output: String(effects) }),
				"operation.cancel": ({ operationId }) => ({ operationId, status: "succeeded", output: String(effects) }),
				"output.read": ({ cursor, limit, reference }, context) => {
					if (reference !== `${context.family}:log`) throw new Error("Unavailable");
					const data = "abcdef".slice(cursor, cursor + limit);
					const next = cursor + data.length;
					return { data, reference, next, eof: next === 6 };
				},
			},
		});
	}
	if (mode === "approval") {
		let identity: DurableApproval | undefined;
		const control = createDurablePeer({
			...trusted,
			transport,
			role: "control",
			peer: "host",
			handlers: {
				"approval.request": (item) => {
					identity = item;
					return { accepted: true };
				},
				"approval.retire": () => ({ accepted: true }),
				interaction: async ({ interactionId, question }) => {
					if (!identity) throw new Error("Invalid decision");
					const decision = await control.request("approval.resolve", {
						...identity,
						target: question,
						allowed: true,
					});
					return { interactionId, answer: decision.accepted ? "yes" : "no" };
				},
			},
		});
		return control;
	}
	const worker = createDurablePeer({
		...trusted,
		transport,
		role: "worker",
		peer: "control",
		handlers: {
			open: ({ sessionId }) => ({ sessionId, position: effects }),
			observe: ({ after }) =>
				after === effects
					? { mode: "resume", position: effects }
					: { mode: "snapshot", position: effects, snapshot: { count: effects } },
			submit: ({ messageId }) => {
				worker.publish({ kind: "progress", eventId: `${messageId}:p`, position: effects, body: "stream" });
				worker.publish({ kind: "committed", eventId: `${messageId}:c`, position: ++effects, body: messageId });
				worker.publish({ kind: "terminal", eventId: `${messageId}:t`, position: effects, body: "done" });
				return { submissionId: `submission:${messageId}`, accepted: true };
			},
			control: ({ turnId }) => ({ accepted: turnId === "turn" }),
		},
	});
	return worker;
}

if (import.meta.main) fixture(createDurableIpc(process), process.argv[2]);
