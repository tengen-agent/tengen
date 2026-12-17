import { channel } from "node:diagnostics_channel";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AssistantMessage, type Context, createAssistantMessageEventStream, type ToolCall } from "@tengen/ai";
import type { SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION } from "../../src/execution/sandbox/authorization-contract.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";
import { isolatedHost, model } from "./isolated-host.js";

function read(id: string, path: string): ToolCall {
	return { type: "toolCall", id, name: "read", arguments: { path, offset: 2, limit: 1 } };
}

const usage = { input: 13, output: 5, cacheRead: 3, cacheWrite: 1 };

async function recorded(...responses: (ToolCall | string)[]) {
	const requests: Context[] = [];
	const fixture = await isolatedHost((_, context) => {
		const response = responses[requests.length];
		requests.push(context);
		if (response === undefined) throw new Error("Unexpected model replay");
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: typeof response === "string" ? [{ type: "text", text: response }] : [response],
			api: model.api,
			model: model.id,
			provider: model.provider,
			stopReason: typeof response === "string" ? "stop" : "toolUse",
			usage: { ...usage, totalTokens: 22, cost: { ...model.cost, total: 0 } },
			timestamp: 1_700_000_000_000 + requests.length,
		};
		stream.push({ type: "start", partial: { ...message, content: [] } });
		if (typeof response === "string") {
			const partial: AssistantMessage = { ...message, content: [{ type: "text", text: "" }] };
			stream.push({ type: "text_start", contentIndex: 0, partial });
			stream.push({ type: "text_delta", contentIndex: 0, delta: response, partial: message });
			stream.push({ type: "text_end", contentIndex: 0, content: response, partial: message });
			stream.push({ type: "done", reason: "stop", message });
		} else {
			const partial = { ...message, content: [{ ...response, arguments: {} }] };
			const args = JSON.stringify(response.arguments);
			stream.push({ type: "toolcall_start", contentIndex: 0, partial });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: args.slice(0, 8), partial });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: args.slice(8), partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: response, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		}
		return stream;
	});
	onTestFinished(() => fixture.dispose());
	return { ...fixture, requests };
}

it("RuntimeHost 流式请求受管 read，已提交事件与离线、重开历史一致，重提只返回原回执", async () => {
	const call = read("read-1", "sample.txt");
	const run = await recorded(call, "answer");
	const file = join(run.workspace, "sample.txt");
	await writeFile(file, "first\noriginal\nlast");
	const audit: unknown[] = [];
	const bus = channel("tengen.runtime-node.file-read");
	const collect = (event: unknown) => audit.push(event);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	const { session, sessionPath } = await run.open();
	const events: SessionEvent[] = [];
	const unsubscribe = session.subscribe((event) => events.push(event));
	const input = { text: "Read line two", messageId: "request-1" };
	const result = await session.prompt(input);
	unsubscribe();
	expect(result).toMatchObject({ status: "completed", turnId: expect.any(String), sessionId: run.sessionId });
	expect(session.readState()).toMatchObject({
		executionMode: "sandbox",
		activeToolNames: ["read"],
		isStreaming: false,
	});
	expect(run.requests[0].tools?.map((tool) => tool.name)).toEqual(["read"]);
	const receipt = {
		role: "toolResult",
		toolName: "read",
		toolCallId: call.id,
		isError: false,
		content: [{ type: "text", text: "2:original\n\n[1 more lines in file. Use offset=3 to continue.]" }],
	};
	expect(run.requests[1].messages.at(-1)).toMatchObject(receipt);
	expect(events.filter((event) => event.type === "model.request.started")).toMatchObject([
		{ turnId: result.turnId, modelCallIndex: 0 },
		{ turnId: result.turnId, modelCallIndex: 1 },
	]);
	expect(
		events.filter((event) => event.channel === "assistant").map((event) => [event.modelCallIndex, event.type]),
	).toEqual([
		[0, "start"],
		[0, "toolcall_start"],
		[0, "toolcall_delta"],
		[0, "toolcall_delta"],
		[0, "toolcall_end"],
		[0, "done"],
		[1, "start"],
		[1, "text_start"],
		[1, "text_delta"],
		[1, "text_end"],
		[1, "done"],
	]);
	const argumentsText = events.flatMap((event) => (event.type === "toolcall_delta" ? [event.delta] : [])).join("");
	expect(JSON.parse(argumentsText)).toEqual(call.arguments);
	expect(events.filter((event) => event.type === "tool.start" || event.type === "tool.end")).toMatchObject([
		{ type: "tool.start", toolName: call.name, toolCallId: call.id, args: call.arguments },
		{ type: "tool.end", toolName: call.name, toolCallId: call.id, isError: false },
	]);
	expect(events.filter((event) => event.type === "usage.update")).toMatchObject([usage, usage]);
	const committed = events.filter((event) => event.type.startsWith("conversation."));
	expect(
		events.flatMap((event) => {
			if (event.type === "conversation.message.appended") return [event.message.role];
			if (
				event.type.startsWith("conversation.turn.") ||
				event.type === "model.request.started" ||
				event.type === "tool.start" ||
				event.type === "tool.end"
			)
				return [event.type];
			return [];
		}),
	).toEqual([
		"conversation.turn.started",
		"user",
		"model.request.started",
		"assistant",
		"tool.start",
		"tool.end",
		"toolResult",
		"model.request.started",
		"assistant",
		"conversation.turn.completed",
	]);
	for (const event of committed) expect(event).toMatchObject({ turnId: result.turnId, sessionId: run.sessionId });
	const messages = committed.filter((event) => event.type === "conversation.message.appended");
	expect(messages[0].messageId).toBe(input.messageId);
	for (const { messageId, entryId } of messages) {
		expect(entryId).toEqual(expect.any(String));
		expect(entryId).not.toBe(messageId);
	}
	expect(messages.map((event) => event.message)).toMatchObject([
		{ role: "user" },
		{ role: "assistant", content: [call] },
		receipt,
		{ role: "assistant", content: [{ type: "text", text: "answer" }] },
	]);
	const history = session.readHistory();
	expect(history).toMatchObject(
		messages.map(({ turnId, messageId, entryId, message }) => ({
			type: "message",
			turnId,
			messageId,
			entryId,
			message,
		})),
	);
	expect(new Set(messages.map((event) => event.messageId)).size).toBe(4);
	expect(new Set(messages.map((event) => event.entryId)).size).toBe(4);
	const document = session.readDocument();
	expect(document.entries.filter((entry) => entry.type === "message")).toMatchObject(
		messages.map(({ entryId, messageId, turnId }, index) => ({
			id: entryId,
			parentId: messages[index - 1]?.entryId ?? null,
			messageId,
			turnId,
		})),
	);
	await run.close();
	await writeFile(file, "first\nchanged");
	expect(await run.readOffline(sessionPath)).toEqual(history);
	const reopened = await run.open({ sessionPath });
	expect(reopened.session.readHistory()).toEqual(history);
	expect(reopened.session.readDocument().entries).toEqual(document.entries);
	expect(reopened.session.readState().isStreaming).toBe(false);
	const replay: SessionEvent[] = [];
	const detach = reopened.session.subscribe((event) => replay.push(event));
	expect(await reopened.session.prompt(input)).toEqual(result);
	detach();
	expect(replay.filter((event) => event.type.startsWith("conversation."))).toEqual([]);
	expect(reopened.session.readHistory()).toEqual(history);
	expect(run.requests).toHaveLength(2);
	expect(audit).toMatchObject([{ decision: "allow", capabilityId: expect.any(String) }]);
});

it("越界读取只服从本次宿主授权：会话许可在本次有效，关闭重开必须重新审批", async () => {
	const outside = "../outside.txt";
	const run = await recorded(
		read("first", outside),
		"ok",
		read("second", outside),
		"ok",
		read("third", outside),
		"denied",
	);
	await writeFile(join(run.workspace, outside), "first\napproved");
	const approvals: string[] = [];
	run.functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, (request) => {
		approvals.push(request.sessionId);
		return approvals.length === 1 ? "allow_session" : "deny";
	});
	const { host, session, sessionPath } = await run.open();
	for (const [index, id] of ["first", "second"].entries()) {
		expect((await session.prompt(id)).status).toBe("completed");
		expect(run.requests[2 * index + 1].messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: id,
			isError: false,
			content: [{ text: "2:approved" }],
		});
	}
	expect(approvals).toEqual([run.sessionId]);
	expect(host.listSandboxGrants(run.sessionId)).toHaveLength(1);
	await run.close();
	await writeFile(join(run.workspace, outside), "first\nnew-private-data");
	const restored = await run.open({ sessionPath });
	expect(restored.host.listSandboxGrants(run.sessionId)).toEqual([]);
	expect((await restored.session.prompt("third")).status).toBe("completed");
	expect(approvals).toEqual([run.sessionId, run.sessionId]);
	expect(run.requests).toHaveLength(6);
	expect(run.requests[5].messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "third", isError: true });
	expect(JSON.stringify(run.requests[5].messages)).not.toContain("new-private-data");
	expect(JSON.stringify(restored.session.readHistory())).not.toContain("new-private-data");
});

it.each(["sandbox", "prepareRead"])("缺失 %s 时拒绝装配并释放已创建的环境，不回退到共享 read", async (missing) => {
	const run = await recorded();
	let released = 0;
	await expect(
		run.open({
			createSessionExecutionEnvironment(context) {
				const environment = createCodingAgentNodeSessionExecutionEnvironment(context);
				return {
					...environment,
					sandbox: {
						createToolSet(options) {
							if (missing === "sandbox") return undefined;
							const tools = environment.sandbox.createToolSet(options);
							if (!tools?.hostServices.prepareRead) throw new Error("Expected the original prepareRead port");
							const { prepareRead: _prepareRead, ...hostServices } = tools.hostServices;
							return { ...tools, hostServices };
						},
					},
					dispose() {
						released++;
						return environment.dispose();
					},
				};
			},
		}),
	).rejects.toThrow(/managed sandbox read/);
	expect(released).toBe(1);
	expect(run.requests).toEqual([]);
});

it("主 Agent 身份不符时拒绝取得产品能力，也不启动模型", async () => {
	const run = await recorded();
	let created = false;
	await expect(
		run.open({
			agentId: "other-agent",
			createSessionExecutionEnvironment(context) {
				created = true;
				return createCodingAgentNodeSessionExecutionEnvironment(context);
			},
		}),
	).rejects.toThrow(/cannot execute Agent other-agent/);
	expect(created).toBe(false);
	expect(run.requests).toEqual([]);
});
