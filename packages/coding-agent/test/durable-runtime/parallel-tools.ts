import { Type } from "@sinclair/typebox";
import { assistant, type BaselineOptions } from "./baseline-session.js";

export function gate() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

export function parallelTools() {
	const slow = gate();
	const external: string[] = [];
	const request = assistant(
		[
			{ type: "toolCall", id: "first", name: "lookup", arguments: { key: "alpha" } },
			{ type: "toolCall", id: "second", name: "lookup", arguments: { key: "beta" } },
		],
		"toolUse",
	);
	const options: Omit<BaselineOptions, "responses"> = {
		composition: { activation: { mode: "explicit", toolNames: ["lookup"] } },
		session: {
			sessionRuntimeTools: [
				{
					scopeUse: ["cli"],
					category: "core",
					tool: {
						name: "lookup",
						label: "Lookup",
						description: "Read one value",
						supportsParallelToolCalls: true,
						inputSchema: Type.Object({ key: Type.String() }, { additionalProperties: false }),
						async execute({ toolCallId, input, signal }) {
							external.push(`${toolCallId}:${input.key}`);
							if (toolCallId === "first") await slow.ready;
							signal.throwIfAborted();
							return { content: [{ type: "text", text: `result:${input.key}` }] };
						},
					},
				},
			],
		},
	};
	return { slow, external, request, options };
}
