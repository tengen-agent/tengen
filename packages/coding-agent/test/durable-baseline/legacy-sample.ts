import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@tengen/ai";
import { createAssistantMessageEventStream } from "@tengen/ai";
import { RuntimeHost } from "@tengen/runtime-core";
import { FileConversationRuntimeSessionFileHistoryReader } from "@tengen/runtime-node/conversation";
import { createCodingAgentRuntimeHostSessionConfig } from "../../src/composition/runtime-host-session-config.js";
import { createCodingAgentRuntimeComposition } from "../fixtures/conversation-persistence.js";

const model: Model<Api> = {
	id: "fixed",
	name: "Fixed",
	api: "openai-responses",
	provider: "offline",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
};

const turns = 10;
const sessionId = "baseline";
const text = "A".repeat(1024);

/** 每个独立 Node 进程只做一次采样；计时之外也校验成功、取消和磁盘恢复，避免把失败当作加速。 */
export async function sampleLegacySession() {
	const cwd = await mkdtemp(join(import.meta.dirname, ".sample-"));
	let calls = 0;
	const open = async (sessionPath?: string) => {
		const composition = await createCodingAgentRuntimeComposition({
			cwd,
			agentDir: join(cwd, "agent"),
			conversationDir: join(cwd, "sessions"),
			modelRegistry: {
				refresh() {},
				getAvailable: () => [model],
				find: (provider, id) => (model.provider === provider && model.id === id ? model : undefined),
				getApiKey: async () => "offline",
				setServerToken() {},
				loadRemoteModels: async () => undefined,
			},
			initialModel: model,
			initialThinkingLevel: "off",
			hookConfigLayers: [],
			enableSubagents: false,
			activation: { mode: "explicit", toolNames: [] },
			streamFn: (_, _context, options) => {
				calls++;
				assert.ok(calls <= turns + 1, "Unexpected model replay");
				const stream = createAssistantMessageEventStream();
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...model.cost, input: 32, output: 256, totalTokens: 288, cost: { ...model.cost, total: 0 } },
					stopReason: "stop",
					timestamp: 1_700_000_000_000 + calls,
				};
				stream.push({ type: "start", partial: { ...message, content: [] } });
				stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
				if (calls <= turns) {
					stream.push({ type: "done", reason: "stop", message });
				} else {
					assert.ok(options?.signal);
					options.signal.addEventListener(
						"abort",
						() => stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
						{ once: true },
					);
				}
				return stream;
			},
		});
		const host = new RuntimeHost({
			sessionBackend: composition.runtimeHostBackend,
		});
		const close = async () => {
			try {
				await host.close();
			} finally {
				await composition.dispose();
			}
		};
		try {
			await host.createSession(
				createCodingAgentRuntimeHostSessionConfig(
					composition.agentRuntime,
					{ sessionId, cwd, includeAgentSkills: false },
					{ sessionPath, scenario: composition.scenario },
				),
			);
			return { host, close };
		} catch (error) {
			await close();
			throw error;
		}
	};

	try {
		const initial = await open();
		const readyMs = performance.now();
		const { host } = initial;
		let firstDeltaMs: number | undefined;
		let cancelMs: number;
		let path: string;
		let initialBytes: number;
		try {
			const file = host.getSessionPath(sessionId);
			assert.ok(file);
			path = file;
			initialBytes = (await stat(path)).size;
			let markReady!: () => void;
			const cancelReady = new Promise<void>((resolve) => {
				markReady = resolve;
			});
			const start = performance.now();
			host.subscribe(sessionId, (event) => {
				if (event.channel !== "assistant" || event.type !== "text_delta" || !event.delta) return;
				firstDeltaMs ??= performance.now() - start;
				if (calls === turns + 1) markReady();
			});
			for (let n = 0; n < turns; n++) {
				assert.equal((await host.prompt(sessionId, { text: `question-${n}` })).status, "completed");
			}
			assert.ok(firstDeltaMs !== undefined);
			const partial = host.prompt(sessionId, { text: "cancel" });
			let timeout: NodeJS.Timeout | undefined;
			try {
				await Promise.race([
					cancelReady,
					partial.then(() => assert.fail("Expected an active stream")),
					new Promise<never>((_, reject) => {
						timeout = setTimeout(() => reject(new Error("Missing partial output")), 5000);
					}),
				]);
			} finally {
				clearTimeout(timeout);
			}
			const cancelStart = performance.now();
			await host.abort(sessionId);
			assert.equal((await partial).status, "cancelled");
			cancelMs = performance.now() - cancelStart;
		} finally {
			await initial.close();
		}
		const growthBytes = (await stat(path)).size - initialBytes;
		const reader = new FileConversationRuntimeSessionFileHistoryReader();
		const readStart = performance.now();
		const { history } = reader.read(path);
		const historyMs = performance.now() - readStart;
		const recoveryStart = performance.now();
		const resumed = await open(path);
		try {
			const view = resumed.host.attach(sessionId, () => undefined);
			const recoveryMs = performance.now() - recoveryStart;
			view.unsubscribe();
			assert.equal(
				history.filter((entry) => entry.type === "message" && entry.message.role === "user").length,
				turns + 1,
			);
			assert.deepEqual(view.history, history);
			assert.equal(calls, turns + 1);
			return {
				readyMs,
				firstDeltaMs,
				cancelMs,
				historyMs,
				recoveryMs,
				peakKiB: process.resourceUsage().maxRSS,
				growthBytes,
				calls,
			};
		} finally {
			await resumed.close();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
