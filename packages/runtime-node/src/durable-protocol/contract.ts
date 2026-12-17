import { type Static, type TProperties, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export type DurableJson = null | boolean | string | number | DurableJson[] | { [key: string]: DurableJson };
export type DurableRole = "control" | "worker" | "host";

const object = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\x00-\\x1f]+$" });
const digest = Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]+$" });
const position = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const role = Type.Union([Type.Literal("worker"), Type.Literal("control"), Type.Literal("host")]);
// 整个帧在进入 Schema 前已经过深度、类型和字节检查。业务 JSON 再由对应领域校验。
const json = Type.Unsafe<DurableJson>(Type.Unknown());
const operation = {
	operationId: id,
	callId: id,
	taskId: id,
	target: Type.String({ minLength: 1, maxLength: 4096 }),
	digest,
};
const result = object({
	operationId: id,
	status: Type.String({ pattern: "^(accepted|busy|waiting|running|succeeded|failed|cancelled|unknown|not_found)$" }),
	output: Type.Optional(Type.String()),
});
const approval = { ...operation, approvalId: id, revision: id, deadline: positive };
const accepted = object({ accepted: Type.Boolean() });
const empty = object({});
const stream = { streamId: id };
const limits = { minimum: 1, maximum: 32 };

function route<P extends TSchema, R extends TSchema>(
	from: DurableRole,
	to: DurableRole | "child",
	params: P,
	response: R,
) {
	return { from, to, params, response };
}

export const methods = {
	drain: route("control", "child", empty, accepted),
	close: route("control", "child", empty, accepted),
	open: route(
		"control",
		"worker",
		object({ backend: Type.Literal("durable"), sessionId: id }),
		object({ sessionId: id, position }),
	),
	submit: route(
		"control",
		"worker",
		object({ messageId: id, input: json }),
		object({ submissionId: id, accepted: Type.Boolean() }),
	),
	control: route(
		"control",
		"worker",
		object({
			turnId: id,
			action: Type.Union([Type.Literal("stop"), Type.Literal("abort"), Type.Literal("continue")]),
		}),
		accepted,
	),
	observe: route(
		"control",
		"child",
		object({ ...stream, window: Type.Integer(limits), after: Type.Optional(position) }),
		Type.Union([
			object({ mode: Type.Literal("snapshot"), position, snapshot: json }),
			object({ mode: Type.Literal("resume"), position }),
		]),
	),
	detach: route("control", "child", object(stream), accepted),
	"operation.start": route("worker", "host", object({ ...operation, input: json }), result),
	"operation.get": route("worker", "host", object(operation), result),
	"operation.cancel": route("worker", "host", object(operation), result),
	"output.read": route(
		"worker",
		"host",
		object({ ...operation, reference: id, cursor: position, limit: Type.Integer({ minimum: 1, maximum: 32768 }) }),
		object({ reference: id, next: position, data: Type.String(), eof: Type.Boolean() }),
	),
	"approval.request": route("host", "control", object(approval), accepted),
	"approval.resolve": route("control", "host", object({ ...approval, allowed: Type.Boolean() }), accepted),
	"approval.retire": route("host", "control", object(approval), accepted),
	interaction: route(
		"host",
		"control",
		object({ interactionId: id, question: Type.String() }),
		object({ interactionId: id, answer: Type.String() }),
	),
};

export type DurableMethod = keyof typeof methods;
export type DurableParams<M extends DurableMethod> = Static<(typeof methods)[M]["params"]>;
export type DurableReply<M extends DurableMethod> = Static<(typeof methods)[M]["response"]>;
export type DurableApproval = DurableParams<"approval.request">;

export function isMethod(method: string): method is DurableMethod {
	return Object.hasOwn(methods, method);
}

export function permitted(method: DurableMethod, from: DurableRole, to: DurableRole) {
	const rule = methods[method];
	return rule.from === from && (rule.to === to || (rule.to === "child" && to !== "control"));
}

export const summaries = {
	invalid: "Invalid protocol message",
	incompatible: "Incompatible protocol, scope or epoch",
	not_ready: "Peer is not ready",
	forbidden: "Method or approval not permitted",
	unavailable: "Capability unavailable",
	conflict: "Request identity conflict",
	busy: "Connection capacity exceeded",
	disconnected: "Connection lost; reconcile before retrying",
	revoked: "Connection revoked",
	expired: "Deadline exceeded; reconcile before retrying",
	failed: "Handler failed; outcome unconfirmed",
	snapshot_required: "Refresh committed snapshot before resuming",
} as const;
export type DurableErrorCode = keyof typeof summaries;

export class DurableProtocolError extends Error {
	readonly retryable: boolean;
	constructor(
		readonly code: DurableErrorCode,
		readonly source: DurableRole,
	) {
		super(summaries[code]);
		this.name = "DurableProtocolError";
		this.retryable = code === "busy";
	}
}

const header = { version: Type.Literal(1), epoch: positive, family: id };
const handshake = { ...header, role, scope: digest, capabilities: Type.Array(id, { maxItems: 32, uniqueItems: true }) };
const correlation = { ...header, requestId: id, exchange: id, executionId: id };
export const eventSchema = object({
	kind: Type.Union([Type.Literal("progress"), Type.Literal("committed"), Type.Literal("terminal")]),
	eventId: id,
	position,
	body: json,
});
export type DurableEvent = Static<typeof eventSchema>;
export const envelope = Type.Union([
	object({ ...handshake, type: Type.Literal("hello") }),
	object({ ...handshake, type: Type.Literal("ready") }),
	object({
		...correlation,
		type: Type.Literal("request"),
		deadline: positive,
		method: id,
		params: json,
		subscription: Type.Optional(id),
		observeOrder: Type.Optional(positive),
	}),
	object({ ...correlation, type: Type.Literal("response"), result: json }),
	object({
		...correlation,
		type: Type.Literal("failure"),
		error: object({ code: id, source: role, retryable: Type.Boolean(), summary: id }),
	}),
	object({ ...header, ...stream, type: Type.Literal("event"), sequence: positive, event: eventSchema }),
	object({ ...header, ...stream, type: Type.Literal("ack"), sequence: positive }),
	object({ ...header, ...stream, type: Type.Literal("gap") }),
]);
export type Frame = Static<typeof envelope>;
export type RequestFrame = Extract<Frame, { type: "request" }>;
export type ReplyFrame = Extract<Frame, { type: "response" | "failure" }>;

export function validReply(method: DurableMethod, params: DurableJson, reply: DurableJson): boolean {
	if (!Value.Check(methods[method].response, reply)) return false;
	if (
		typeof reply !== "object" ||
		!reply ||
		Array.isArray(reply) ||
		typeof params !== "object" ||
		!params ||
		Array.isArray(params)
	)
		return false;
	const fields: Record<string, DurableJson> = reply;
	for (const field of ["operationId", "interactionId", "sessionId", "reference"]) {
		if (Object.hasOwn(reply, field) && fields[field] !== params[field]) return false;
	}
	if (method === "output.read") {
		const { cursor, limit } = params as DurableParams<"output.read">;
		const { next, data, eof } = reply as DurableReply<"output.read">;
		return next >= cursor && (eof || next > cursor) && next - cursor <= limit && Buffer.byteLength(data) <= limit;
	}
	return method !== "observe" || fields.mode === "snapshot" || params.after === fields.position;
}
