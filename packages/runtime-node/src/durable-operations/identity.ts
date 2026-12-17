import { createHash } from "node:crypto";

export interface OperationIdentity {
	readonly operationId: string;
	readonly taskId: string;
	readonly callId: string;
	/** 宿主可复核的稳定资源身份（含版本），不能只用展示名。 */
	readonly target: string;
	readonly digest: string;
}

function sha256(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

export function validId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 4096 && !!value.trim() && !value.includes("\0");
}

export function bindIdentity(value: OperationIdentity, family: string, subject: string) {
	const { operationId, taskId, callId, target, digest } = value;
	if (
		![operationId, taskId, callId, target].every(validId) ||
		typeof digest !== "string" ||
		digest.length !== 64 ||
		/[^a-f0-9]/.test(digest)
	) {
		throw new Error("invalid_operation_identity");
	}
	const identity = Object.freeze({ operationId, taskId, callId, target, digest });
	return {
		identity,
		key: sha256(JSON.stringify(operationId)),
		// 同一逻辑调用换键、换主体或换目标也不能再次执行；连接代次不参与幂等键。
		call: sha256(JSON.stringify([family, taskId, callId])),
		binding: sha256(JSON.stringify([family, subject, taskId, callId, target, digest])),
	};
}

// 与 Durable 准入一致：对象键按字符串排序，数组保序。不能让 undefined、稀疏项或 NaN 隐式变成 null。
function canonical(value: unknown, depth = 0): string {
	if (depth > 64) throw new Error("invalid_operation_input");
	if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		if (Object.keys(value).length !== value.length) throw new Error("invalid_operation_input");
		return `[${Array.from(value, (entry) => canonical(entry, depth + 1)).join(",")}]`;
	}
	if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
		throw new Error("invalid_operation_input");
	}
	const fields = Object.entries(value).sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1));
	return `{${fields.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry, depth + 1)}`).join(",")}}`;
}

export function operationDigest(input: unknown): string {
	return sha256(canonical(input));
}

export function snapshot(input: unknown, digest: string): unknown {
	const encoded = canonical(input);
	if (sha256(encoded) !== digest) throw new Error("operation_digest_mismatch");
	return JSON.parse(encoded);
}
