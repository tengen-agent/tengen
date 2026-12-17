import { Type } from "@tengen/ai";
import { expect, it } from "vitest";
import type { AgentPluginRuntimeEffect } from "../../src/model-context/index.js";
import { PluginToolEffectCommits } from "../../src/plugins/runtime/tool-effect-commits.js";
import { block, call, productSession } from "./product-turn.js";

const follow = (text: string): AgentPluginRuntimeEffect => ({ type: "requestContinuation", result: { text } });

it.each([
	{ more: false, explicit: false },
	{ more: true, explicit: false },
	{ more: true, explicit: true },
])("续跑已消费后安全停止：重开只交付尚未消费的项（后续：$more，显式键：$explicit）", async ({ more, explicit }) => {
	const run = await productSession({
		fixedGeneration: true,
		replies: [
			call("initialize_example", "init"),
			"first",
			call("initialize_example", "checkpoint"),
			"resumed",
			...(more ? ["second"] : []),
			call("initialize_example", "init"),
			"fresh",
			"done",
		],
		invoke: async ({ trigger }) => ({
			value: "ok",
			effects:
				trigger.toolCallId === "checkpoint"
					? []
					: [
							explicit
								? { type: "requestContinuation", result: { text: "first follow-up", idempotencyKey: "fixed" } }
								: follow("first follow-up"),
							...(more ? [follow("next follow-up")] : []),
						],
		}),
	});
	let owner = "";
	run.session.subscribe((event) => {
		if (event.type === "conversation.turn.started") owner = event.turnId;
		if (event.type === "tool.end" && event.toolCallId === "checkpoint")
			run.host.requestStopAtCheckpoint(run.sessionId, owner);
	});
	expect((await run.session.prompt({ text: "create" })).status).toBe("cancelled");
	expect(run.requests[2].messages.at(-1)).toMatchObject({ role: "user", content: [{ text: "first follow-up" }] });
	const { host, session } = await run.reopen();
	await host.continue(run.sessionId);
	expect(run.requests).toHaveLength(more ? 5 : 4);
	if (more)
		expect(run.requests[4].messages.at(-1)).toMatchObject({ role: "user", content: [{ text: "next follow-up" }] });
	expect(run.calls).toHaveLength(2);
	if (!more) {
		expect((await session.prompt({ text: "another" })).status).toBe("completed");
		expect(run.requests.at(-1)?.messages.at(-1)).toMatchObject({
			role: "user",
			content: [{ text: "first follow-up" }],
		});
		expect(run.calls).toHaveLength(3);
	}
});

const provider = { pluginId: "example", id: "instructions", activationId: "a", handlerId: "instructions-a" };
const config = {
	systemPromptProviderContributions: [provider],
	toolContributions: [
		{
			...provider,
			id: "init",
			name: "initialize_example",
			handlerId: "init-a",
			description: "init",
			parameters: Type.Object({ value: Type.String() }),
			scope_use: ["cli"],
		},
	],
};
it("Provider 已消费的无键请求不能因工具没有效果而丢失原来源", async () => {
	let providers = 0;
	const run = await productSession({
		fixedGeneration: true,
		replies: ["first", call("initialize_example", "checkpoint"), "resumed", "unexpected"],
		pluginRuntime: {
			readAgentPlugins: () => config,
			invokeSystemPrompt: async () => {
				providers++;
				return [follow("from provider")];
			},
			invokeTool: async () => ({ value: "ok", effects: [] }),
		},
	});
	let owner = "";
	run.session.subscribe((event) => {
		if (event.type === "conversation.turn.started") owner = event.turnId;
		if (event.type === "tool.end") run.host.requestStopAtCheckpoint(run.sessionId, owner);
	});
	expect((await run.session.prompt({ text: "begin" })).status).toBe("cancelled");
	expect(run.requests[1].messages.at(-1)).toMatchObject({ role: "user", content: [{ text: "from provider" }] });
	const { host } = await run.reopen();
	await host.continue(run.sessionId);
	expect(providers).toBe(1);
	expect(run.requests).toHaveLength(3);
});

function receipt(callId: string) {
	const commits = new PluginToolEffectCommits();
	const binding = commits.bind("original", config);
	commits.provider("original", provider, [block("instructions")]);
	commits.capture("original", { blocks: [], metadata: { cwd: "isolated", dateTime: "now" } });
	commits.stage("original", callId, "example", [block("approved")], () => {});
	const payload = structuredClone(binding.stagedTool(callId));
	if (!payload) throw new Error("Missing tool payload");
	return { toolName: "initialize_example", callId, details: { pluginId: "example", toolId: "init" }, payload };
}

it.each([
	"provider",
	"activation",
	"handler",
	"tool",
	"call",
	"block",
	"schema",
	"inconsistent",
	"details",
	"duplicate",
	"provider-turn",
])("恢复整批效果时拒绝来源不一致：%s", (fault) => {
	const commits = new PluginToolEffectCommits();
	const binding = commits.bind("resume", config);
	const first = receipt("one");
	const next = receipt("two");
	switch (fault) {
		case "provider":
			first.payload.providers[0].pluginId = "unknown";
			break;
		case "duplicate":
			first.payload.providers.push(first.payload.providers[0]);
			break;
		case "provider-turn":
			first.payload.providers[0].turnId = "unrelated";
			break;
		case "activation":
			first.payload.providers[0].activationId = "changed";
			break;
		case "handler":
			first.payload.providers[0].handlerId = "other";
			break;
		case "details":
			first.details.pluginId = "other";
			break;
		case "tool":
			first.details.toolId = "missing";
			break;
		case "call":
			first.callId = "other";
			break;
		case "block":
			first.payload.batch.effects = [
				{
					type: "addBlock",
					block: {
						id: "plugin.other.block",
						type: "plugin",
						content: "fake",
						source: { kind: "plugin", pluginId: "other" },
						priority: 700,
						enabled: true,
					},
				},
			];
			break;
		case "schema":
			Reflect.set(next.payload.batch, "effects", [{ type: "requestContinuation", result: 42 }]);
			break;
		case "inconsistent":
			next.payload.providers[0].effects = [block("wrong")];
			break;
	}
	expect(() =>
		binding.restoreTools(
			fault === "inconsistent" ? [first, next] : [fault === "schema" ? next : first],
			() => true,
			() => false,
		),
	).toThrow();
	expect(commits.restored("resume")).toBeUndefined();
});
