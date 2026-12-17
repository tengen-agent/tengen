import type { UserInput } from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";

function object(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
export function isInputMetadata(
	data: unknown,
): data is Pick<RuntimeTurnPrompt, "context" | "attachments" | "promptRef" | "metadata"> {
	if (
		!object(data) ||
		Object.keys(data).some((key) => !["attachments", "context", "promptRef", "metadata"].includes(key)) ||
		(data.metadata !== undefined && !object(data.metadata))
	)
		return false;
	const { promptRef, attachments, context } = data;
	return (
		(promptRef === undefined ||
			(object(promptRef) && typeof promptRef.kind === "string" && typeof promptRef.name === "string")) &&
		(attachments === undefined ||
			(Array.isArray(attachments) &&
				attachments.every(
					(a) =>
						object(a) &&
						typeof a.path === "string" &&
						(a.kind === "file" || a.kind === "directory" || a.kind === "image"),
				))) &&
		(context === undefined ||
			(Array.isArray(context) &&
				context.every(
					(c) =>
						object(c) &&
						typeof c.type === "string" &&
						typeof c.modelVisible === "boolean" &&
						(typeof c.content === "string" ||
							(Array.isArray(c.content) &&
								c.content.every(
									(b) =>
										object(b) &&
										((b.type === "text" && typeof b.text === "string") ||
											(b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string")),
								))),
				)))
	);
}
export function restoreInput(content: UserInput, messageId: string, data: unknown = {}): RuntimeTurnPrompt {
	if (!isInputMetadata(data)) throw new Error("Invalid Durable input metadata");
	const text =
		typeof content === "string"
			? content
			: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	const images = typeof content === "string" ? [] : content.filter((part) => part.type === "image");
	// Chord 的事务草稿是 Proxy；离开事务前只物化已验证的 JSON 值。
	return JSON.parse(JSON.stringify({ ...data, text, messageId, ...(images.length && { images }) }));
}
