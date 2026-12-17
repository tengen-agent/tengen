import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Api, createAssistantMessage, createAssistantMessageEventStream, type Model, Type } from "@tengen/ai";
import { RuntimeModel } from "@tengen/runtime-core";
import { controls } from "../../src/admission.js";
import { createDurableSessionBackend } from "../../src/index.js";
import { acquireFamily } from "../../src/storage/lease.js";

export const sessionId = "recovery";
const model: Model<Api> = {
	id: "faux-1",
	name: "Offline",
	api: "openai-responses",
	provider: "faux",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

export function open(directory: string, sessionPath?: string, crash?: "model" | "tool") {
	const backend = createDurableSessionBackend({
		directory,
		bind: async () => ({
			sessionId,
			cwd: directory,
			agentId: "isolated",
			revision: "v1",
			model: new RuntimeModel({
				initialModel: model,
				initialThinkingLevel: "off",
				catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
				credentials: { resolve: async () => "offline", refreshAuth: async () => undefined },
			}),
			stream() {
				appendFileSync(join(directory, "effects"), "model\n");
				if (crash === "model") process.exit(77);
				const output = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				output.push({ type: "start", partial: { ...message, content: [] } });
				if (crash === "tool") {
					message.content.push({ type: "toolCall", name: "read", id: "call-1", arguments: { path: "fixture" } });
					message.stopReason = "toolUse";
				} else {
					message.content.push({ type: "text", text: "Recorded response" });
				}
				output.push({ type: "done", message, reason: crash === "tool" ? "toolUse" : "stop" });
				return output;
			},
			read: {
				name: "read",
				label: "Read",
				description: "Read fixture",
				inputSchema: Type.Object({ path: Type.String() }),
				async execute() {
					appendFileSync(join(directory, "effects"), "read\n");
					if (crash === "tool") process.exit(77);
					throw new Error("Unexpected read");
				},
			},
			dispose: async () => undefined,
		}),
	});
	return backend.createAssembly({ sessionId, sessionPath, executionMode: "sandbox", getSessionId: () => sessionId });
}

export async function interrupt(directory: string, path: string, stage: string) {
	if (stage === "model" || stage === "tool") {
		const session = await open(directory, path, stage);
		await session.corePorts.turnControl.prompt({ text: "interrupt", messageId: "in-flight" });
		throw new Error(`Did not enter ${stage}`);
	}

	// 使用真实 Pi 提交，精确停在屏障登记、摘要请求及摘要写回之后；故意不回填 Task ID。
	const lease = await acquireFamily(directory, sessionId, path);
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	faux.setResponses([
		() => {
			appendFileSync(join(directory, "effects"), "summary\n");
			if (stage === "summarizing") process.exit(77);
			return fauxAssistantMessage("Durable summary");
		},
	]);
	const harness = await Harness.open(
		await openNodeSqliteStorage(lease.path),
		{ models, registry: createRegistry(), settings: { compaction: { enabled: false, keepRecentTokens: 1 } } },
		ctx,
	);
	const root = await harness.root(ctx);
	await root.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
	await root.commit(async (tx) => {
		(await tx.doc(controls, root.id)).barrier = { previous: 0 };
	}, ctx);
	if (stage === "before-task") process.exit(77);
	const task = await harness.waitForTask(await root.compact("keep relevant facts", ctx), ctx);
	if (task.state.outcome.status !== "completed" || !task.state.outcome.result.submissionId) {
		throw new Error("Missing compaction write receipt");
	}
	process.exit(77);
}
