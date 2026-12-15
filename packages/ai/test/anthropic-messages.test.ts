import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/providers/anthropic/messages.js";
import { buildAnthropicParams } from "../src/providers/anthropic/request.js";
import { convertTools } from "../src/providers/anthropic/tools.js";
import type { Message, Model, Tool } from "../src/types.js";

const model: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

describe("Anthropic message conversion", () => {
	it("omits user images for a text-only model", () => {
		const converted = convertMessages(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "inspect" },
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
					],
					timestamp: 1,
				},
			],
			{ ...model, input: ["text"] },
			false,
		);

		expect(converted[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "inspect" }],
		});
	});

	it("groups consecutive tool results into one user message", () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "Read",
				content: [{ type: "text", text: "one" }],
				isError: false,
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "Read",
				content: [{ type: "text", text: "two" }],
				isError: false,
				timestamp: 2,
			},
		];

		const converted = convertMessages(messages, model, false);

		expect(converted).toHaveLength(1);
		expect(converted[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "call-1", content: "one" },
				{ type: "tool_result", tool_use_id: "call-2", content: "two" },
			],
		});
	});

	it("omits tool-result images for a text-only model", () => {
		const converted = convertMessages(
			[
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
					],
					isError: false,
					timestamp: 1,
				},
			],
			{ ...model, input: ["text"] },
			false,
		);

		expect(converted[0]).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call-1",
					content:
						"Read image file [image/png]\nImage content omitted because the current model does not support image input.",
				},
			],
		});
	});

	it("adds cache control to the final string user message", () => {
		const converted = convertMessages([{ role: "user", content: "Hello", timestamp: 1 }], model, false, {
			type: "ephemeral",
			ttl: "1h",
		});

		expect(converted[0]?.content).toEqual([
			{ type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } },
		]);
	});

	it("preserves empty signed thinking blocks for multi-turn replay while dropping unsigned empty thinking", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: "sig-omitted-1" },
					{ type: "thinking", thinking: "   " },
					{ type: "text", text: "Done" },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
		];

		const converted = convertMessages(messages, model, false);

		expect(converted[0]).toEqual({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "", signature: "sig-omitted-1" },
				{ type: "text", text: "Done" },
			],
		});
	});

	it.each([false, true])("端点开关只改变工具参数的增量传输，OAuth=%s", (oauth) => {
		const tools = ["edit", "write"].map((name) => ({ name, description: name, parameters: Type.Object({}) }));
		const context = { messages: [], tools };
		const enabled = buildAnthropicParams({ ...model, fineGrainedToolStreaming: true }, context, oauth);
		const disabled = buildAnthropicParams({ ...model, fineGrainedToolStreaming: false }, context, oauth);
		expect(enabled.tools).toMatchObject(
			(oauth ? ["Edit", "Write"] : ["edit", "write"]).map((name) => ({ name, eager_input_streaming: true })),
		);
		expect(disabled.stream).toBe(true);
		expect(disabled.tools).toHaveLength(2);
		for (const tool of disabled.tools ?? []) expect(tool).not.toHaveProperty("eager_input_streaming");
		expect({ ...enabled, tools: disabled.tools }).toEqual(disabled);
	});

	it("uses Claude Code tool casing only for OAuth requests", () => {
		const tools: Tool[] = [
			{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) },
		];

		expect(convertTools(tools, true)[0]?.name).toBe("Read");
		expect(convertTools(tools, false)[0]?.name).toBe("read");
	});
});
