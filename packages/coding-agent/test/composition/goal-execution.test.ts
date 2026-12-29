import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AdapterRegistry,
	type Context,
	createGoogleAdapter,
	createRegistrySimpleStream,
	type GoogleContentSender,
	type Message,
	type Model,
} from "@tengen/ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_GOAL_UPDATE,
} from "../../src/features/goal/index.js";
import { CODING_AGENT_TODO_READ } from "../../src/features/todo/todo-session-extension-contract.js";
import { createCodingAgentRuntimeComposition } from "../fixtures/conversation-persistence.js";

const MODEL: Model<"google-generative-ai"> = {
	id: "gemini-3.8-flash-high",
	name: "Gemini Test",
	api: "google-generative-ai",
	provider: "cli-proxy-api.google",
	baseUrl: "https://provider.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_000,
	maxTokens: 1_000,
};

describe("Goal execution through the Google provider", () => {
	const disposals: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const dispose of disposals.splice(0).reverse()) await dispose();
	});

	async function createSession() {
		const directory = await mkdtemp(join(tmpdir(), "goal-google-"));
		disposals.push(() => rm(directory, { recursive: true, force: true }));
		const requests: Array<Parameters<GoogleContentSender>[0]> = [];
		const contexts: Context[] = [];
		const responses: unknown[] = [];
		const adapter = createGoogleAdapter({
			send: async (params, request) => {
				requests.push(structuredClone(params));
				contexts.push(structuredClone(request.context));
				expect(params.contents).not.toEqual([]);
				const response = responses.shift();
				if (!response) throw new Error("Unexpected extra model request");
				return chunks(response);
			},
		});
		const registry = new AdapterRegistry();
		registry.register({ ...adapter, streamSimple: (request) => adapter.stream(request) });
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir: directory,
			cwd: directory,
			workspaceFacts: "Isolated test workspace",
			modelRegistry: {
				refresh() {},
				getAvailable: () => [MODEL],
				find: (provider, id) => (provider === MODEL.provider && id === MODEL.id ? MODEL : undefined),
				getApiKey: async () => "test-key",
				setServerToken() {},
				loadRemoteModels: async () => undefined,
			},
			initialModel: MODEL,
			initialThinkingLevel: "off",
			enableSubagents: false,
			activation: { mode: "explicit", toolNames: ["todo"] },
			streamFn: createRegistrySimpleStream(registry),
		});
		disposals.push(() => composition.dispose());
		const options = { sessionId: "goal-session", cwd: directory };
		let session = await composition.createSession(options);
		disposals.push(() => session.dispose());
		async function reopen() {
			await session.dispose();
			session = await composition.resumeSession(options);
			return session;
		}
		return { session, reopen, requests, contexts, responses };
	}

	it.each(["new", "existing", "resumed"] as const)(
		"%s session: retrieves the goal, completes Todo, and keeps startup context out of history",
		async (scenario) => {
			const { session: initial, reopen, requests, contexts, responses } = await createSession();
			const priorInputs = scenario === "existing" ? ["Earlier task"] : [];
			for (const text of priorInputs) {
				responses.push(textResponse("Earlier answer"));
				await initial.prompt({ text });
			}
			const objective = "测试一下todo就停止";
			const goal = await initial.invokeExtension(CODING_AGENT_GOAL_CREATE, { objective });
			const session = scenario === "resumed" ? await reopen() : initial;
			if (scenario === "resumed") {
				expect(await session.invokeExtension(CODING_AGENT_GOAL_STATE_READ, undefined)).toMatchObject({
					status: "paused",
					objective,
				});
				await session.invokeExtension(CODING_AGENT_GOAL_UPDATE, { goalId: goal.goalId, status: "active" });
			}
			const firstRequest = requests.length;
			responses.push(
				toolResponse("get_goal", {}),
				toolResponse("todo", { description: "Create a test Todo", action: "create", items: ["Test Todo"] }),
				toolResponse("todo", { description: "Finish the test Todo", action: "update", id: 1, status: "done" }),
				toolResponse("update_goal", { goal_id: goal.goalId, status: "complete" }),
				textResponse("Todo tested; stopped."),
			);

			if (scenario === "resumed") await session.continue();
			else await session.prompt({ text: objective });

			const history = await session.readMessages();
			expect(history.filter((message) => message.role === "assistant" && message.failure)).toEqual([]);
			expect(requests).toHaveLength(firstRequest + 5);
			for (const request of requests.slice(firstRequest)) {
				expect(request.config?.systemInstruction).not.toContain(objective);
				expect(request.config?.systemInstruction).not.toContain("<goal_objective>");
			}
			const first = contexts[firstRequest];
			expect(first?.systemPrompt).toContain("# Goal mode is active");
			expect(first?.systemPrompt).toContain("get_goal");
			const firstInputs = first?.messages.filter(({ role }) => role === "user").map(messageText);
			if (scenario === "resumed") {
				expect(firstInputs).toEqual([expect.stringContaining("get_goal")]);
				expect(firstInputs?.[0]).not.toContain(objective);
				expect(firstInputs?.[0]).not.toContain("system instructions");
			} else {
				expect(firstInputs).toEqual([...priorInputs, objective]);
			}
			expect(contexts[firstRequest + 1]?.messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "get_goal",
				content: [{ type: "text", text: expect.stringContaining(objective) }],
			});
			expect(JSON.stringify(requests[firstRequest + 2]?.contents)).toContain("Created 1 todo items");
			expect(JSON.stringify(requests[firstRequest + 3]?.contents)).toContain('"functionResponse"');
			expect(contexts.at(-1)?.systemPrompt).not.toContain("# Goal mode is active");
			expect(await session.invokeExtension(CODING_AGENT_TODO_READ, undefined)).toEqual([
				{ id: 1, content: "Test Todo", status: "done" },
			]);
			expect(await session.invokeExtension(CODING_AGENT_GOAL_STATE_READ, undefined)).toMatchObject({
				status: "complete",
				continuationCount: 0,
			});
			expect(history.filter(({ role }) => role === "user").map(messageText)).toEqual(
				scenario === "resumed" ? [] : [...priorInputs, objective],
			);
			expect(history.at(-1)).toMatchObject({ content: [{ type: "text", text: "Todo tested; stopped." }] });
		},
	);

	it("uses ordinary user input without adding goal startup context", async () => {
		const { session, contexts, responses } = await createSession();
		const goal = await session.invokeExtension(CODING_AGENT_GOAL_CREATE, { objective: "Test Todo" });
		responses.push(toolResponse("update_goal", { goal_id: goal.goalId, status: "paused" }), textResponse("Paused."));

		await session.prompt({ text: "Pause this goal" });

		expect(contexts[0]?.messages.map(messageText)).toEqual(["Pause this goal"]);
		expect(await session.invokeExtension(CODING_AGENT_GOAL_STATE_READ, undefined)).toMatchObject({
			status: "paused",
			continuationCount: 0,
		});
	});
});

async function* chunks(response: unknown): AsyncIterable<unknown> {
	yield response;
}

function toolResponse(name: string, args: Record<string, unknown>) {
	return {
		candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" }],
	};
}

function textResponse(text: string) {
	return { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] };
}

function messageText(message: Message): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
