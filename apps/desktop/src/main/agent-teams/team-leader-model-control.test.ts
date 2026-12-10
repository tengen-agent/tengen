import { createAgentTeamFixture, type TeamRosterSnapshot, type TeamSessionDocument } from "@tengen/agent-team";
import { createAssistantMessage } from "@tengen/ai";
import type {
	ConversationDocument,
	HistoryEntry,
	RuntimeHost,
	SessionConfig,
	SessionEvent,
} from "@tengen/runtime-core";
import type { ConversationMessageRecord } from "@tengen/runtime-core/conversation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamMemberModelPreference } from "../../shared/agent-team-member-model.js";
import { registerPresetPluginBlueprints } from "./preset-plugin-blueprints.testing.js";
import type { AvailableModelDescriptor } from "./team-member-model-policy.js";
import { AgentTeamSessionService } from "./team-session-service.js";

vi.mock("../conversations/resolve-session-config.js", () => ({
	resolveDesktopSessionConfig: vi.fn(async (config: SessionConfig) => ({ config })),
}));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("../ipc/fs.js", () => ({ readDesktopConfig: vi.fn(async () => ({})) }));
vi.mock("../sandbox/capability.js", () => ({ assertSandboxAvailableForMode: vi.fn(async () => undefined) }));
vi.mock("../runtime.js", () => ({ getSharedRuntime: vi.fn() }));

const availableModels: readonly AvailableModelDescriptor[] = [
	{
		provider: "anthropic",
		id: "sonnet",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		reasoning: true,
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "medium",
		input: ["text", "image"],
		contextWindow: 200_000,
	},
	{
		provider: "anthropic",
		id: "opus",
		name: "Claude Opus",
		api: "anthropic-messages",
		reasoning: true,
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "high",
		input: ["text", "image"],
		contextWindow: 200_000,
	},
	{
		provider: "openai",
		id: "fast",
		name: "Fast Plain",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
	},
];

interface FakeSession {
	readonly sessionId: string;
	readonly sessionPath: string;
	readonly config: SessionConfig;
	readonly entries: ConversationDocument["entries"][number][];
	revision: number;
	readonly history: HistoryEntry[];
	readonly settingsUpdates: Array<{ modelKey?: string; thinkingLevel?: string }>;
	readonly prompts: Array<{ text: string; modelKey?: string; reasoning?: string }>;
}

function createFakeRuntime(options?: { failOnceOnSession?: (sessionId: string, promptCount: number) => boolean }) {
	let seq = 0;
	const sessions = new Map<string, FakeSession>();
	const listeners = new Map<string, Set<(event: SessionEvent) => void>>();
	const createdConfigs: SessionConfig[] = [];

	const emit = (sessionId: string, event: SessionEvent) => {
		for (const listener of listeners.get(sessionId) ?? []) listener(event);
	};

	const appendAssistantReply = (session: FakeSession, text: string, modelKey?: string) => {
		const [provider = "anthropic", model = "sonnet"] = (modelKey ?? "anthropic/sonnet").split("/");
		const message = {
			...createAssistantMessage({ api: "anthropic-messages", provider, model }, { timestamp: Date.now() }),
			content: [{ type: "text" as const, text }],
		};
		const entryId = `entry-${++seq}`;
		session.history.push({ type: "message", entryId, message } as unknown as HistoryEntry);
		emit(session.sessionId, { type: "agent_end" } as unknown as SessionEvent);
	};

	const runtime = {
		createSession: vi.fn(async (config: SessionConfig) => {
			createdConfigs.push(config);
			const sessionId = config.sessionId ?? `rt-${++seq}`;
			const sessionPath = config.sessionPath ?? `/tmp/${sessionId}.jsonl`;
			const existing = [...sessions.values()].find((item) => item.sessionPath === sessionPath);
			const session: FakeSession = {
				sessionId,
				sessionPath,
				config,
				entries: existing?.entries ?? [],
				revision: existing?.revision ?? 0,
				history: existing?.history ?? [],
				settingsUpdates: [],
				prompts: [],
			};
			sessions.set(sessionId, session);
			return { sessionId };
		}),
		disposeSession: vi.fn(async (sessionId: string) => {
			sessions.delete(sessionId);
		}),
		getSessionPath: vi.fn((sessionId: string) => sessions.get(sessionId)?.sessionPath),
		readSessionDocument: vi.fn((sessionId: string): ConversationDocument => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			return {
				identity: { sessionId, createdAt: 1 },
				journalVersion: 1,
				revision: session.revision,
				activeLeafId: session.entries.at(-1)?.id ?? null,
				entries: [...session.entries],
			};
		}),
		getFullHistory: vi.fn((sessionId: string) => sessions.get(sessionId)?.history ?? []),
		readSessionActiveToolNames: vi.fn(() => ["team_list_members", "team_delegate_task"]),
		setSessionActiveToolNames: vi.fn(),
		readSessionAvailableTools: vi.fn(() => new Map()),
		subscribe: vi.fn((sessionId: string, listener: (event: SessionEvent) => void) => {
			const set = listeners.get(sessionId) ?? new Set();
			set.add(listener);
			listeners.set(sessionId, set);
			return () => set.delete(listener);
		}),
		getState: vi.fn((sessionId: string) => ({
			sessionId,
			isStreaming: false,
			executionMode: "full-access",
			contextPercent: 0,
			contextWindow: 200_000,
			messageCount: 0,
			activeToolNames: [],
		})),
		appendConversationMessage: vi.fn(async (sessionId: string, record: ConversationMessageRecord) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			session.entries.push({
				type: "message",
				id: record.id,
				parentId: null,
				timestamp: String(record.timestamp),
				kind: record.kind,
				turnId: record.turnId,
				author: record.author,
				message: record.message,
			} as unknown as ConversationDocument["entries"][number]);
			session.revision += 1;
			return { entryId: record.id };
		}),
		appendSessionMetadataEntry: vi.fn(async (sessionId: string, customType: string, data: unknown) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			session.entries.push({
				type: "custom",
				id: `meta-${++seq}`,
				parentId: null,
				timestamp: String(Date.now()),
				customType,
				data,
			} as unknown as ConversationDocument["entries"][number]);
			session.revision += 1;
		}),
		updateSettings: vi.fn(async (sessionId: string, patch: { modelKey?: string; thinkingLevel?: string }) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			session.settingsUpdates.push({ ...patch });
		}),
		promptWhenAvailable: vi.fn(
			async (sessionId: string, request: { text: string; modelKey?: string; reasoning?: string }) => {
				const session = sessions.get(sessionId);
				if (!session) throw new Error(`Session not found: ${sessionId}`);
				session.prompts.push({ text: request.text, modelKey: request.modelKey, reasoning: request.reasoning });
				if (options?.failOnceOnSession?.(sessionId, session.prompts.length)) {
					return {
						status: "failed" as const,
						error: { code: "ECONNRESET", message: "transient", retryable: true },
					};
				}
				appendAssistantReply(session, `Done: ${request.text}`, request.modelKey);
				return { status: "completed" as const };
			},
		),
		retry: vi.fn(async (sessionId: string) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			const latestModel = session.settingsUpdates.at(-1)?.modelKey;
			appendAssistantReply(session, "Retried successfully", latestModel);
		}),
		continue: vi.fn(async (sessionId: string) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			const latestModel = session.settingsUpdates.at(-1)?.modelKey;
			appendAssistantReply(session, "Continued successfully", latestModel);
		}),
		deliverSessionContext: vi.fn(async (sessionId: string) => {
			const session = sessions.get(sessionId);
			if (!session) throw new Error(`Session not found: ${sessionId}`);
			const latestModel = session.settingsUpdates.at(-1)?.modelKey;
			appendAssistantReply(session, "Integrated notifications", latestModel);
		}),
		abort: vi.fn(async () => undefined),
		deleteSession: vi.fn(async () => undefined),
		setExecutionMode: vi.fn(async () => undefined),
	} as unknown as RuntimeHost;

	return { runtime, sessions, createdConfigs };
}

describe("AgentTeam leader-controlled member model end-to-end integration", () => {
	beforeEach(() => {
		registerPresetPluginBlueprints();
		vi.clearAllMocks();
	});

	it("supports leader model selection across team_delegate_task, team_retry_task, team_send_message(question), listMembers, and mid-session reconfiguration", async () => {
		const document = createAgentTeamFixture();
		const team = document.teams[0];
		if (!team) throw new Error("missing fixture team");
		const leader = team.members.find((member) => member.id === team.leaderMemberId);
		const worker = team.members.find((member) => member.id !== team.leaderMemberId);
		if (!leader || !worker) throw new Error("fixture requires at least 2 members");

		let failNextWorkerPrompt = false;
		let preferences: Record<string, TeamMemberModelPreference> = {
			[worker.id]: {
				agentProfileId: worker.binding.agentProfileId,
				modelKey: "anthropic/sonnet",
				reasoning: "low",
				leaderControl: {
					enabled: true,
					allowedModelKeys: ["anthropic/sonnet", "anthropic/opus", "openai/fast"],
				},
			},
		};
		const { runtime, sessions, createdConfigs } = createFakeRuntime({
			failOnceOnSession: (sessionId) => {
				if (failNextWorkerPrompt && sessionId === workerRuntimeId) {
					failNextWorkerPrompt = false;
					return true;
				}
				return false;
			},
		});
		const service = new AgentTeamSessionService({
			runtime,
			readDocument: async () => document,
			readMemberModelPreference: async (_teamId, memberId) => preferences[memberId],
			listMemberModelPreferences: async () => ({ ...preferences }),
			readAvailableModels: () => availableModels,
		});

		const session: TeamSessionDocument = await service.create(team, document, {
			id: "ws-1",
			kind: "session",
			cwd: "/tmp/ws",
		});
		const leaderRuntimeId = session.memberRuntime[leader.id]!.sessionId;
		const workerRuntimeId = session.memberRuntime[worker.id]!.sessionId;

		// 1. Leader prompt includes <team_member_model_controls>, while worker prompt and shared prefix do not.
		const leaderConfig = sessions.get(leaderRuntimeId)!.config as SessionConfig & {
			systemPromptCachePrefixAddon?: string;
			systemPromptVolatileAddon?: string;
		};
		const workerConfig = sessions.get(workerRuntimeId)!.config as SessionConfig & {
			systemPromptCachePrefixAddon?: string;
			systemPromptVolatileAddon?: string;
		};
		expect(leaderConfig.systemPromptCachePrefixAddon).not.toContain("<team_member_model_controls>");
		expect(workerConfig.systemPromptVolatileAddon).not.toContain("<team_member_model_controls>");
		expect(leaderConfig.systemPromptVolatileAddon).toContain("<team_member_model_controls>");
		expect(leaderConfig.systemPromptVolatileAddon).toContain("anthropic/opus (Claude Opus)");

		// 2. team_list_members exposes modelControl ONLY to the leader.
		const listTool = (
			leaderConfig as unknown as {
				sessionRuntimeTools: readonly {
					tool: { name: string; execute: (ctx: unknown) => Promise<{ details: TeamRosterSnapshot }> };
				}[];
			}
		).sessionRuntimeTools.find((entry) => entry.tool.name === "team_list_members")!.tool;
		const leaderRoster = (
			await listTool.execute({
				sessionId: leaderRuntimeId,
				turnId: "t0",
				toolCallId: "c0",
				input: {},
				signal: new AbortController().signal,
			})
		).details;
		const workerRoster = (
			await listTool.execute({
				sessionId: workerRuntimeId,
				turnId: "t0",
				toolCallId: "c0",
				input: {},
				signal: new AbortController().signal,
			})
		).details;
		expect(leaderRoster.members.find((m) => m.participantId === worker.id)?.modelControl?.allowedModels).toHaveLength(
			3,
		);
		expect(workerRoster.members.find((m) => m.participantId === worker.id)?.modelControl).toBeUndefined();

		// 3. Leader delegates with a non-reasoning model without specifying reasoning -> explicitly sets thinkingLevel="off".
		const taskPort = service.taskControls(session.id);
		const delegated = await taskPort.delegateTask({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-1",
			toolCallId: "call-del-1",
			signal: new AbortController().signal,
			requestId: "req-fast",
			targetHandle: worker.handle,
			objective: "Quick lookup",
			modelKey: "openai/fast",
		});
		expect(delegated.workItem.modelOverride).toEqual({ modelKey: "openai/fast", reasoning: "off" });
		const waited = await taskPort.waitTasks({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-1",
			toolCallId: "call-wait-1",
			signal: new AbortController().signal,
			teamTaskIds: [delegated.teamTaskId],
			timeoutMs: 5_000,
		});
		expect(waited.tasks[0]?.workItem.state).toBe("completed");
		expect(sessions.get(workerRuntimeId)!.settingsUpdates.at(-1)).toEqual({
			modelKey: "openai/fast",
			thinkingLevel: "off",
		});

		// 4. Rejects reasoning without model on delegateTask.
		await expect(
			taskPort.delegateTask({
				sourceRuntimeSessionId: leaderRuntimeId,
				sourceTurnId: "lead-turn-1",
				toolCallId: "call-del-bad",
				signal: new AbortController().signal,
				requestId: "req-bad",
				targetHandle: worker.handle,
				objective: "Bad",
				reasoning: "high",
			}),
		).rejects.toThrow("reasoning cannot be specified without model");

		// 5. Failing task -> leader retries via team_retry_task with upgraded model/reasoning; non-leader self-retry with model is rejected.
		failNextWorkerPrompt = true;
		const failedTask = await taskPort.delegateTask({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-2",
			toolCallId: "call-del-2",
			signal: new AbortController().signal,
			requestId: "req-retry",
			targetHandle: worker.handle,
			objective: "Deep audit",
			modelKey: "anthropic/sonnet",
			reasoning: "low",
		});
		const waitingSnapshot = await taskPort.waitTasks({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-2",
			toolCallId: "call-wait-2",
			signal: new AbortController().signal,
			teamTaskIds: [failedTask.teamTaskId],
			timeoutMs: 5_000,
		});
		expect(waitingSnapshot.tasks[0]?.workItem.state).toBe("waiting");

		await expect(
			taskPort.resumeTask({
				sourceRuntimeSessionId: workerRuntimeId,
				sourceTurnId: "worker-turn",
				toolCallId: "call-self-retry",
				signal: new AbortController().signal,
				teamTaskId: failedTask.teamTaskId,
				mode: "retry",
				modelKey: "anthropic/opus",
				reasoning: "high",
			}),
		).rejects.toThrow("Only the team leader");

		const retried = await taskPort.resumeTask({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-2",
			toolCallId: "call-retry",
			signal: new AbortController().signal,
			teamTaskId: failedTask.teamTaskId,
			mode: "retry",
			modelKey: "anthropic/opus",
			reasoning: "high",
		});
		expect(retried.workItem.modelOverride).toEqual({ modelKey: "anthropic/opus", reasoning: "high" });
		const completedRetry = await taskPort.waitTasks({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-2",
			toolCallId: "call-wait-3",
			signal: new AbortController().signal,
			teamTaskIds: [failedTask.teamTaskId],
			timeoutMs: 5_000,
		});
		expect(completedRetry.tasks[0]?.workItem.state).toBe("completed");
		expect(sessions.get(workerRuntimeId)!.settingsUpdates.at(-1)).toEqual({
			modelKey: "anthropic/opus",
			thinkingLevel: "high",
		});

		// 6. team_send_message(question) with model/reasoning persists on delivery & workItem; inform and non-leader rejected.
		const messagePort = service.messageControls(session.id);
		const modelIdentity = { api: "anthropic-messages", provider: "anthropic", model: "sonnet" };
		await expect(
			messagePort.sendMessage({
				sourceRuntimeSessionId: leaderRuntimeId,
				sourceTurnId: "lead-turn-3",
				toolCallId: "call-msg-inform",
				signal: new AbortController().signal,
				requestId: "msg-inform",
				recipientHandles: [worker.handle],
				intent: "inform",
				text: "FYI",
				modelIdentity,
				modelKey: "anthropic/opus",
			}),
		).rejects.toThrow('only allowed when intent is "question"');

		await expect(
			messagePort.sendMessage({
				sourceRuntimeSessionId: workerRuntimeId,
				sourceTurnId: "worker-turn-3",
				toolCallId: "call-msg-worker",
				signal: new AbortController().signal,
				requestId: "msg-worker",
				recipientHandles: [leader.handle],
				intent: "question",
				text: "Need help?",
				modelIdentity,
				modelKey: "anthropic/opus",
			}),
		).rejects.toThrow("Only the team leader");

		const sentQuestion = await messagePort.sendMessage({
			sourceRuntimeSessionId: leaderRuntimeId,
			sourceTurnId: "lead-turn-3",
			toolCallId: "call-msg-q",
			signal: new AbortController().signal,
			requestId: "msg-q",
			recipientHandles: [worker.handle],
			intent: "question",
			text: "Verify invariants?",
			modelIdentity,
			modelKey: "anthropic/opus",
			reasoning: "high",
		});
		const stateAfterQuestion = await service.readCollaborationState(session.id);
		const delivery = stateAfterQuestion.deliveries.find((d) => d.id === sentQuestion.deliveryIds[0]);
		expect(delivery?.modelOverride).toEqual({ modelKey: "anthropic/opus", reasoning: "high" });
		const questionWork = stateAfterQuestion.workItems.find((w) => w.id === delivery?.workItemId);
		expect(questionWork?.modelOverride).toEqual({ modelKey: "anthropic/opus", reasoning: "high" });
		if (questionWork) {
			await taskPort.waitTasks({
				sourceRuntimeSessionId: leaderRuntimeId,
				sourceTurnId: "lead-turn-3",
				toolCallId: "call-wait-q",
				signal: new AbortController().signal,
				teamTaskIds: [questionWork.id],
				timeoutMs: 5_000,
			});
		}

		// 7. Mid-session preference change reconfigures ONLY the leader runtime, keeping worker runtime intact.
		const createCallsBefore = createdConfigs.length;
		preferences = {
			[worker.id]: {
				agentProfileId: worker.binding.agentProfileId,
				leaderControl: { enabled: true, allowedModelKeys: ["openai/fast"] },
			},
		};
		await service.send(session.id, {
			requestId: "user-msg-after-config",
			text: "Next round",
			targetMemberIds: [],
		});
		expect(createdConfigs.length).toBe(createCallsBefore + 1);
		const reconfiguredLeaderConfig = createdConfigs.at(-1) as SessionConfig & {
			systemPromptVolatileAddon?: string;
		};
		expect(reconfiguredLeaderConfig.systemPromptVolatileAddon).toContain("openai/fast");
		expect(reconfiguredLeaderConfig.systemPromptVolatileAddon).not.toContain("anthropic/opus");
	});
});
