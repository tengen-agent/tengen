// @vitest-environment jsdom

import { createConversationUserMessage } from "@shared/conversation";
import { type InputSegment, segmentsToText } from "@shared/lib/input-tokens";
import type { ChatConversationItem, OpenSessionOptions, SessionExecutionMode } from "@shared/store/atoms";
import { getDefaultStore } from "jotai";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSessionAttach } from "./session-attach.fixture";

const mocks = vi.hoisted(() => ({
	applyLocalRename: vi.fn(),
	ensureLocalSession: vi.fn(),
	loadSessions: vi.fn(async () => undefined),
	navigate: vi.fn(async () => undefined),
	perfSessionSwitchBegin: vi.fn(() => "00000000-0000-4000-8000-000000000001"),
	perfSessionSwitchComplete: vi.fn(),
	perfSessionSwitchMark: vi.fn(),
	prompt: vi.fn(),
}));

function visibleTexts(messages: readonly ChatConversationItem[]): Array<string | undefined> {
	return messages.flatMap((message) => (message.kind === "event" ? [] : [message.text]));
}

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.navigate,
}));

vi.mock("@domains/project/hooks/useProjects", () => ({
	useProjectActions: () => ({
		applyLocalRename: mocks.applyLocalRename,
		ensureLocalSession: mocks.ensureLocalSession,
		loadSessions: mocks.loadSessions,
	}),
}));

vi.mock("@domains/plugins/runtime/plugin-events", () => ({
	waitForPluginHostReady: async () => undefined,
	waitForPluginHostFirstReady: async () => undefined,
}));

vi.mock("@domains/plugins/runtime/plugin-host-bridge", () => ({
	pluginSendMessageRef: { current: null },
}));

vi.mock("@shared/i18n", () => ({
	i18n: { t: (key: string) => key },
}));

vi.mock("@shared/lib/app-monitor-events", () => ({
	BUILTIN_KNOWLEDGE_RETRIEVAL_ACTION_ID: "builtin:knowledge-retrieval",
	recordInputActionsUsed: vi.fn(),
	recordInputContextUsed: vi.fn(),
}));

vi.mock("@shared/lib/perf-session-switch", () => ({
	perfSessionSwitchBegin: mocks.perfSessionSwitchBegin,
	perfSessionSwitchComplete: mocks.perfSessionSwitchComplete,
	perfSessionSwitchMark: mocks.perfSessionSwitchMark,
}));

vi.mock("../services/context-composition-cache", () => ({
	clearCachedContextComposition: vi.fn(),
	resolveSessionContextComposition: () => undefined,
	writeCachedContextComposition: vi.fn(),
}));

interface SessionManagerProbe {
	openSession(
		cwd: string,
		sessionPath?: string,
		executionMode?: SessionExecutionMode,
		options?: OpenSessionOptions,
	): Promise<void>;
	sendMessage(): Promise<unknown>;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolvePromise: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return {
		promise,
		resolve(value) {
			resolvePromise?.(value);
		},
	};
}

function installStorage(): void {
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		clear: () => values.clear(),
		getItem: (key: string) => values.get(key) ?? null,
		removeItem: (key: string) => void values.delete(key),
		setItem: (key: string, value: string) => void values.set(key, value),
	});
}

function userHistory(text: string, entryId: string) {
	return [
		{
			type: "message" as const,
			entryId,
			message: { role: "user" as const, content: text, timestamp: 1 },
		},
	];
}

const cwd = "C:\\workspace";
const firstSessionPath = "C:\\sessions\\first.jsonl";
const firstCanonicalPath = "C:\\sessions\\first.conversation.jsonl";
const secondSessionPath = "C:\\sessions\\second.jsonl";

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let manager: SessionManagerProbe | null = null;
let pendingPrompt: Deferred<void> | null = null;

beforeEach(() => {
	installStorage();
	vi.resetModules();
	vi.clearAllMocks();
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.append(container);
	pendingPrompt = deferred<void>();
	mocks.prompt.mockImplementation(() => pendingPrompt?.promise ?? Promise.resolve());
});

afterEach(async () => {
	pendingPrompt?.resolve(undefined);
	await act(async () => {
		await Promise.resolve();
		root?.unmount();
	});
	container?.remove();
	root = null;
	container = null;
	manager = null;
	pendingPrompt = null;
	vi.unstubAllGlobals();
});

it("切回仍在执行的会话时保留尚未进入历史快照的乐观用户消息", { timeout: 30_000 }, async () => {
	const {
		activeSessionAtom,
		chatMessagesAtom,
		inputSegmentsAtom,
		inputValueAtom,
		mentionedFilesAtom,
		reasoningByModelAtom,
		selectedModelAtom,
	} = await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const inputSegments: InputSegment[] = [
		{ kind: "text", text: "keep " },
		{ kind: "file", path: "C:/workspace/screenshot.png" },
		{ kind: "text", text: " as a file" },
	];
	const inputText = segmentsToText(inputSegments);
	store.set(selectedModelAtom, "test/chosen");
	store.set(reasoningByModelAtom, { "test/chosen": "high" });
	store.set(activeSessionAtom, {
		cwd,
		runtimeId: "runtime-first",
		sessionPath: firstSessionPath,
	});
	store.set(chatMessagesAtom, []);
	store.set(inputValueAtom, inputText);
	store.set(inputSegmentsAtom, inputSegments);
	store.set(mentionedFilesAtom, [{ path: "C:/workspace/screenshot.png", name: "screenshot.png", isDirectory: false }]);

	const getFullHistory = vi.fn(async () => []);
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async (config: { sessionPath?: string }) => ({
			cwd,
			sessionId: config.sessionPath === firstSessionPath ? "runtime-first" : "runtime-second",
			sessionPath: config.sessionPath === firstSessionPath ? firstCanonicalPath : secondSessionPath,
		})),
		getFullHistory,
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async (sessionId: string) =>
			sessionId === "runtime-first" ? firstSessionPath : secondSessionPath,
		),
		openViewer: vi.fn(async () => ({ history: [] })),
		getState: vi.fn(async (sessionId: string) => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "full-access" as const,
			isStreaming: sessionId === "runtime-first",
			messageCount: 0,
			model: null,
			scenario: "project" as const,
		})),
		prompt: mocks.prompt,
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach(sessionApi),
		},
	});

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});

	let sendPromise: Promise<unknown> | undefined;
	await act(async () => {
		sendPromise = manager?.sendMessage();
		await Promise.resolve();
	});
	expect(mocks.prompt).toHaveBeenCalledTimes(1);
	expect(mocks.prompt).toHaveBeenCalledWith(
		"runtime-first",
		expect.objectContaining({
			text: inputText,
			modelKey: "test/chosen",
			reasoning: "high",
			attachments: [{ kind: "file", path: "C:/workspace/screenshot.png" }],
		}),
		undefined,
	);
	expect(visibleTexts(store.get(chatMessagesAtom))).toContain(inputText);
	expect(store.get(chatMessagesAtom).find((message) => message.kind === "user")).toMatchObject({
		inputSegments,
		attachments: [{ kind: "file", path: "C:/workspace/screenshot.png" }],
	});

	await act(async () => {
		await manager?.openSession(cwd, secondSessionPath);
		await manager?.openSession(cwd, firstSessionPath);
	});

	// canonical 历史仍为空，但按 runtimeId 保存的待确认气泡必须跨过会话水合继续显示。
	expect(visibleTexts(store.get(chatMessagesAtom))).toContain(inputText);
	expect(store.get(activeSessionAtom)?.sessionPath).toBe(firstCanonicalPath);
	expect(mocks.perfSessionSwitchBegin).toHaveBeenCalledTimes(2);
	expect(sessionApi.create).toHaveBeenNthCalledWith(
		1,
		expect.objectContaining({ sessionPath: secondSessionPath }),
		"conversation",
		{ interactionId: "00000000-0000-4000-8000-000000000001" },
	);
	expect(sessionApi.create).toHaveBeenNthCalledWith(
		2,
		expect.objectContaining({ sessionPath: firstSessionPath }),
		"conversation",
		{ interactionId: "00000000-0000-4000-8000-000000000001" },
	);
	expect(mocks.perfSessionSwitchComplete).toHaveBeenCalledWith("completed", "00000000-0000-4000-8000-000000000001");

	pendingPrompt?.resolve(undefined);
	await sendPromise;
});

it.each(["manual", "threshold"] as const)("压缩期间切走再切回，只有真实回合维持回复状态（%s）", async (reason) => {
	const { activeSessionAtom, contextUsageAtom, isCompactingAtom, isConversationBusyAtom } = await import(
		"@shared/store/atoms"
	);
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const sessionId = "runtime-first";
	const inTurn = reason === "threshold";
	const base = { schemaVersion: 1, channel: "runtime", sessionId, source: "runtime-core", timestamp: 1 } as const;
	type AttachHandlers = Parameters<typeof window.tengen.session.attach>[1];
	let emit: AttachHandlers["onEvent"];
	const session = {
		create: async ({ sessionPath }: { sessionPath: string }) => ({
			cwd,
			sessionPath,
			sessionId: sessionPath === firstSessionPath ? sessionId : "runtime-second",
		}),
		openViewer: async () => ({ history: [] }),
		getFullHistory: async () => [],
		getQueueState: async () => ({ paused: false, entries: [] }),
		getState: async (id: string) => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 100_000,
			executionMode: "full-access",
			isStreaming: id === sessionId,
			model: null,
			scenario: "project",
		}),
		attach: async (id: string, { onSnapshot, onEvent }: AttachHandlers) => {
			if (id !== sessionId) {
				onSnapshot({ history: [] });
				return vi.fn();
			}
			emit = onEvent;
			onSnapshot({ history: [], ...(inTurn ? { runningTurnId: "turn-1" } : {}) });
			onEvent({
				...base,
				eventId: "context",
				type: "session.context.state",
				state: {
					sessionId,
					revision: 1,
					usage: { percent: 91, tokens: 91_000, contextWindow: 100_000 },
					compaction: { status: "running", eligibility: { status: "unknown" } },
				},
			});
			if (inTurn) {
				onEvent({ ...base, eventId: "start", type: "conversation.turn.started", turnId: "turn-1" });
				onEvent({ ...base, eventId: "compact", type: "compaction.start", reason });
			}
			return vi.fn();
		},
	};
	vi.stubGlobal("tengen", { session });
	store.set(activeSessionAtom, { cwd, runtimeId: sessionId, sessionPath: firstSessionPath });
	store.set(isCompactingAtom, true);
	function Probe() {
		manager = useSessionManager();
		return null;
	}
	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});
	await act(async () => manager?.openSession(cwd, secondSessionPath));
	expect(store.get(isCompactingAtom)).toBe(false);
	await act(async () => manager?.openSession(cwd, firstSessionPath));
	expect(store.get(isCompactingAtom)).toBe(true);
	expect(store.get(isConversationBusyAtom)).toBe(inTurn);
	await act(async () => {
		emit({
			...base,
			eventId: "end",
			type: "compaction.end",
			reason,
			success: true,
			contextPercent: 13,
			contextWindow: 100_000,
		});
	});
	expect(store.get(contextUsageAtom)?.percent).toBe(13);
	expect(store.get(isCompactingAtom)).toBe(false);
	expect(store.get(isConversationBusyAtom)).toBe(inTurn);

	if (!inTurn) {
		act(() => emit({ ...base, eventId: "next", type: "conversation.turn.started", turnId: "turn-1" }));
		expect(store.get(isConversationBusyAtom)).toBe(true);
	}
	act(() => emit({ ...base, eventId: "cancel", type: "conversation.turn.cancelled", turnId: "turn-1" }));
	expect(store.get(isConversationBusyAtom)).toBe(false);
});

it("新会话先导航并完成一帧绘制，再创建 runtime，同时保留暂存消息", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, chatMessagesAtom, pendingSessionCreationAtom } = await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const frames: FrameRequestCallback[] = [];
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback);
		return frames.length;
	});
	const onPromptReady = vi.fn();
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async () => ({
			cwd,
			sessionId: "runtime-new",
			sessionPath: firstCanonicalPath,
		})),
		getFullHistory: vi.fn(async () => []),
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async () => firstCanonicalPath),
		getState: vi.fn(async () => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "sandbox" as const,
			isStreaming: false,
			messageCount: 0,
			model: null,
			scenario: "project" as const,
		})),
		prompt: vi.fn(),
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach(sessionApi),
		},
	});
	store.set(activeSessionAtom, null);
	const stagedUser = createConversationUserMessage({ id: "staged-user", text: "hello" });
	store.set(chatMessagesAtom, [stagedUser]);

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});

	let opening: Promise<void> | undefined;
	await act(async () => {
		opening = manager?.openSession(cwd, undefined, "sandbox", {
			navigateBeforeCreate: true,
			preserveMessagesBeforeCreate: true,
			onPromptReady,
			interactionId: "interaction-new",
		});
		await Promise.resolve();
	});

	expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" });
	expect(sessionApi.create).not.toHaveBeenCalled();
	expect(store.get(pendingSessionCreationAtom)).toEqual({ cwd, interactionId: "interaction-new" });
	expect(store.get(chatMessagesAtom)).toEqual([stagedUser]);

	await act(async () => {
		frames.shift()?.(0);
		frames.shift()?.(16);
		await opening;
	});

	expect(sessionApi.create).toHaveBeenCalledOnce();
	expect(onPromptReady).toHaveBeenCalledOnce();
	expect(store.get(pendingSessionCreationAtom)).toBeNull();
	expect(store.get(activeSessionAtom)?.runtimeId).toBe("runtime-new");
	expect(store.get(chatMessagesAtom)).toEqual([stagedUser]);
});

async function submitNewGoal(level: string | undefined, modelKey: string | null = "test/chosen") {
	const atoms = await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const { useNewSessionSend } = await import("../components/new-session/useNewSessionSend");
	const store = getDefaultStore();
	store.set(atoms.selectedModelAtom, modelKey);
	store.set(atoms.reasoningByModelAtom, { "test/other": "low", ...(level ? { "test/chosen": level } : {}) });
	const frames: FrameRequestCallback[] = [];
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
	const settings = deferred<Error | undefined>();
	const events: unknown[] = [];
	const session = withSessionAttach({
		create: async () => {
			events.push("created");
			return { cwd, sessionId: "runtime-goal", sessionPath: firstCanonicalPath };
		},
		subscribe: async () => vi.fn(),
		updateSettings: async (sessionId: string, patch: Parameters<typeof window.tengen.session.updateSettings>[1]) => {
			events.push({ sessionId, ...patch });
			const failure = await settings.promise;
			if (failure) throw failure;
			events.push("configured");
		},
		startGoal: async (sessionId: string, request: Parameters<typeof window.tengen.session.startGoal>[1]) => {
			events.push({ sessionId, ...request });
			return { status: "completed", turnId: "turn-goal" };
		},
		dispose: async (sessionId: string) => events.push({ disposed: sessionId }),
		getState: async () => ({ model: { provider: "test", id: "chosen" }, activeToolNames: [], scenario: "project" }),
		getQueueState: async () => ({ paused: false, entries: [] }),
		prompt: async () => events.push("prompt"),
	});
	vi.stubGlobal("tengen", { session });
	let send: ReturnType<typeof useNewSessionSend>["send"];
	function Probe() {
		const { openSession, sendMessage } = useSessionManager();
		send = useNewSessionSend({ cwd, executionMode: "sandbox", openSession, sendMessage }).send;
		return null;
	}
	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});
	let started!: Promise<void>;
	store.set(atoms.inputValueAtom, "Finish the release");
	await act(async () => {
		started = send(undefined, { startGoal: true });
		// 提交后改变全局模型选择，不能改写已提交的目标。
		if (modelKey) store.set(atoms.selectedModelAtom, "test/other");
		store.set(atoms.reasoningByModelAtom, { "test/chosen": "medium", "test/other": "low" });
	});
	expect(events).toEqual([]);
	await act(async () => {
		frames.shift()?.(0);
		frames.shift()?.(16);
	});
	return { atoms, events, settings, started, store };
}

it.each(["high", "off", undefined])("新目标使用提交时的模型及记忆档位，配置生效后才启动：%s", async (level) => {
	const { events, settings, started } = await submitNewGoal(level);
	const selection = { sessionId: "runtime-goal", modelKey: "test/chosen", ...(level ? { thinkingLevel: level } : {}) };
	expect(events).toEqual(["created", selection]);
	await act(async () => {
		settings.resolve(undefined);
		await started;
	});
	expect(events).toEqual([
		"created",
		selection,
		"configured",
		expect.objectContaining({
			sessionId: "runtime-goal",
			text: "Finish the release",
			messageId: expect.any(String),
			modelKey: "test/chosen",
			...(level ? { reasoning: level } : {}),
		}),
	]);
	if (!level) expect(events[3]).not.toHaveProperty("reasoning");
});

it("未选模型时新目标沿用会话默认配置", async () => {
	const { events, started } = await submitNewGoal(undefined, null);
	await started;
	expect(events).toEqual([
		"created",
		expect.objectContaining({ sessionId: "runtime-goal", text: "Finish the release" }),
	]);
});

it.each(["失败", "切走"])("新目标配置期间%s时不以默认配置启动，也不遗留创建状态", async (outcome) => {
	const { atoms, events, settings, started, store } = await submitNewGoal("high");
	const selection = { sessionId: "runtime-goal", modelKey: "test/chosen", thinkingLevel: "high" };
	expect(events).toEqual(["created", selection]);
	await act(async () => {
		if (outcome === "切走") atoms.detachSessionFnRef.current?.();
		settings.resolve(outcome === "失败" ? new Error("model unavailable") : undefined);
		await started;
	});
	expect(events).toEqual(["created", selection, outcome === "失败" ? { disposed: "runtime-goal" } : "configured"]);
	expect(store.get(atoms.pendingSessionCreationAtom)).toBeNull();
	expect(store.get(atoms.activeSessionAtom)).toBeNull();
});

it.each(["full", "confirmed", "appended", "window"] as const)(
	"快速切换时只有最后一次打开可以提交：%s",
	{ timeout: 10_000 },
	async (mode) => {
		const { activeSessionAtom, chatMessagesAtom, pendingSessionOpenAtom } = await import("@shared/store/atoms");
		const { useSessionManager } = await import("./useSessionManager");
		const store = getDefaultStore();
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		const firstCreate = deferred<{ cwd: string; sessionId: string; sessionPath: string }>();
		const secondCreate = deferred<{ cwd: string; sessionId: string; sessionPath: string }>();
		const firstViewer = deferred<{ history: ReturnType<typeof userHistory> }>();
		const idle: Array<() => void> = [];
		vi.stubGlobal("requestIdleCallback", (callback: () => void) => idle.push(callback));
		const secondViewer = deferred<{ history: ReturnType<typeof userHistory>; previewId?: string }>();
		const secondSessionPath =
			mode === "window" ? "C:\\sessions\\indexed.conversation.jsonl" : "C:\\sessions\\second.jsonl";
		const indexedHistory = deferred<void>();
		const sessionApi = {
			autoTitle: vi.fn(),
			create: vi.fn((config: { sessionPath?: string }) =>
				config.sessionPath === firstSessionPath ? firstCreate.promise : secondCreate.promise,
			),
			getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
			getSessionPath: vi.fn(async (sessionId: string) =>
				sessionId === "runtime-first" ? firstCanonicalPath : secondSessionPath,
			),
			openViewer: vi.fn((path: string) => (path === firstSessionPath ? firstViewer.promise : secondViewer.promise)),
			openHistoryWindow: async () => {
				await indexedHistory.promise;
				return {
					handleId: "window-id",
					pages: ["first-entry", "second-preview"].map((id, index) => ({
						startIndex: index,
						bytes: 90,
						rows: [{ kind: "user", id, turnId: id, entryId: id, height: 80, text: "preview" }],
					})),
					tail: { page: 1, history: userHistory("second preview", "second-preview") },
				};
			},
			readHistoryPage: async () => ({ page: 0, history: userHistory("older question", "first-entry") }),
			closeHistoryWindow: async () => undefined,
			attach: vi.fn(
				async (_id: string, handlers: Parameters<typeof window.tengen.session.attach>[1], previewId?: string) => {
					if (mode === "window") handlers.onSnapshot({ history: [], confirmedWindow: previewId });
					else if (mode === "full")
						handlers.onSnapshot({ history: userHistory("second preview", "second-preview") });
					else
						handlers.onSnapshot({
							history: mode === "appended" ? userHistory("new turn", "next") : [],
							reusePrefix: { previewId: previewId ?? "missing", count: 1 },
						});
					return vi.fn();
				},
			),
			getState: vi.fn(async () => ({
				activeToolNames: [],
				contextPercent: null,
				contextWindow: 128_000,
				executionMode: "full-access" as const,
				isStreaming: false,
				messageCount: 0,
				model: null,
				scenario: "project" as const,
			})),
			prompt: vi.fn(),
			subscribe: vi.fn(async () => vi.fn()),
			updateSettings: vi.fn(async () => undefined),
		};
		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: {
				batchTasks: { resumeTaskWithText: vi.fn() },
				config: { get: vi.fn() },
				dialog: { persistImages: vi.fn() },
				session: sessionApi,
			},
		});
		store.set(activeSessionAtom, { cwd, runtimeId: "runtime-current", sessionPath: "C:\\sessions\\current.jsonl" });
		store.set(chatMessagesAtom, [createConversationUserMessage({ id: "old", text: "old session" })]);

		function Probe() {
			manager = useSessionManager();
			return null;
		}

		await act(async () => {
			root = createRoot(container as HTMLDivElement);
			root.render(createElement(Probe));
		});

		let firstOpening: Promise<void> | undefined;
		await act(async () => {
			firstOpening = manager?.openSession(cwd, firstSessionPath, undefined, { interactionId: "open-first" });
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(store.get(pendingSessionOpenAtom)).toEqual({
			cwd,
			interactionId: "open-first",
			sessionPath: firstSessionPath,
		});
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(store.get(chatMessagesAtom)).toEqual([]);
		expect(sessionApi.create).not.toHaveBeenCalled();
		expect(sessionApi.openViewer).toHaveBeenCalledWith(firstSessionPath, "preview");

		let secondOpening: Promise<void> | undefined;
		await act(async () => {
			secondOpening = manager?.openSession(cwd, secondSessionPath, undefined, { interactionId: "open-second" });
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(store.get(pendingSessionOpenAtom)?.interactionId).toBe("open-second");

		await act(async () => {
			indexedHistory.resolve();
			secondViewer.resolve({ history: userHistory("second preview", "second-preview"), previewId: "second-id" });
			await Promise.resolve();
		});
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(visibleTexts(store.get(chatMessagesAtom))).toEqual(
			mode === "window" ? ["preview", "second preview"] : ["second preview"],
		);
		expect(mocks.perfSessionSwitchMark).toHaveBeenCalledWith("session-preview-history-committed", "open-second");
		expect(mocks.perfSessionSwitchMark).not.toHaveBeenCalledWith("session-create-end", "open-second");
		expect(sessionApi.create).not.toHaveBeenCalled();
		const previewMessages = store.get(chatMessagesAtom);

		await act(async () => {
			frames.shift()?.(0);
			frames.shift()?.(16);
			await Promise.resolve();
		});
		expect(sessionApi.create).toHaveBeenCalledOnce();
		expect(sessionApi.create).toHaveBeenCalledWith(
			expect.objectContaining({ sessionPath: secondSessionPath }),
			"conversation",
			{ interactionId: "open-second" },
		);

		await act(async () => {
			secondCreate.resolve({ cwd, sessionId: "runtime-second", sessionPath: secondSessionPath });
			await secondOpening;
		});
		expect(store.get(activeSessionAtom)?.runtimeId).toBe("runtime-second");
		expect(store.get(pendingSessionOpenAtom)).toBeNull();
		expect(store.get(chatMessagesAtom)).toBe(previewMessages);
		await act(async () => {
			for (const callback of idle.splice(0)) callback();
		});
		const reconciled = store.get(chatMessagesAtom);
		if (mode === "confirmed") expect(reconciled).toBe(previewMessages);
		expect(visibleTexts(reconciled)).toEqual(
			mode === "appended"
				? ["second preview", "new turn"]
				: mode === "window"
					? ["preview", "second preview"]
					: ["second preview"],
		);
		expect(reconciled[0]).toBe(previewMessages[0]);
		if (mode !== "appended")
			expect(mocks.perfSessionSwitchMark).toHaveBeenCalledWith(
				"session-history-commit-skipped-equivalent",
				"open-second",
			);

		await act(async () => {
			firstViewer.resolve({ history: userHistory("stale first preview", "first-preview") });
			firstCreate.resolve({ cwd, sessionId: "runtime-first", sessionPath: firstCanonicalPath });
			await firstOpening;
		});

		expect(store.get(activeSessionAtom)?.runtimeId).toBe("runtime-second");
		expect(store.get(chatMessagesAtom)).toBe(reconciled);
		if (mode === "window") {
			const { requestHistoryRange } = await import("../services/history-window-view");
			await act(async () => requestHistoryRange(reconciled, 0, 0));
			expect(visibleTexts(store.get(chatMessagesAtom))).toEqual(["older question", "second preview"]);
		}
		expect(mocks.perfSessionSwitchComplete).toHaveBeenCalledWith("cancelled", "open-first");
		expect(mocks.perfSessionSwitchComplete).toHaveBeenCalledWith("completed", "open-second");
	},
);

it("会话恢复期间立即接受发送并在订阅就绪后派发到目标 Runtime", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, chatMessagesAtom, inputValueAtom, pendingSessionOpenAtom } = await import(
		"@shared/store/atoms"
	);
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const frames: FrameRequestCallback[] = [];
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback);
		return frames.length;
	});
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async () => ({ cwd, sessionId: "runtime-second", sessionPath: secondSessionPath })),
		getFullHistory: vi.fn(async () => userHistory("history", "history-user")),
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async () => secondSessionPath),
		getState: vi.fn(async () => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "full-access" as const,
			isStreaming: false,
			messageCount: 1,
			model: null,
			scenario: "project" as const,
		})),
		openViewer: vi.fn(async () => ({ history: userHistory("history", "history-user") })),
		prompt: mocks.prompt,
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn(async () => []) },
			session: withSessionAttach(sessionApi),
		},
	});
	store.set(activeSessionAtom, { cwd, runtimeId: "runtime-current", sessionPath: firstSessionPath });
	store.set(chatMessagesAtom, []);

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});

	let opening: Promise<void> | undefined;
	let sending: Promise<unknown> | undefined;
	await act(async () => {
		opening = manager?.openSession(cwd, secondSessionPath, undefined, { interactionId: "open-send" });
		await Promise.resolve();
		await Promise.resolve();
		store.set(inputValueAtom, "send while restoring");
		sending = manager?.sendMessage();
		await Promise.resolve();
	});

	expect(store.get(pendingSessionOpenAtom)?.interactionId).toBe("open-send");
	expect(visibleTexts(store.get(chatMessagesAtom))).toEqual(["history", "send while restoring"]);
	expect(store.get(inputValueAtom)).toBe("");
	expect(mocks.prompt).not.toHaveBeenCalled();

	await act(async () => {
		frames.shift()?.(0);
		frames.shift()?.(16);
		await opening;
		await Promise.resolve();
	});
	expect(sessionApi.subscribe).toHaveBeenCalledWith("runtime-second", expect.any(Function));
	expect(mocks.prompt).toHaveBeenCalledWith(
		"runtime-second",
		expect.objectContaining({ text: "send while restoring" }),
		undefined,
	);
	const messagesAfterDispatch = store.get(chatMessagesAtom);
	expect(visibleTexts(messagesAfterDispatch)).toEqual(["history", "send while restoring", ""]);
	expect(messagesAfterDispatch.at(-1)).toMatchObject({
		kind: "agent",
		role: "assistant",
		phase: "streaming",
	});

	pendingPrompt?.resolve(undefined);
	await sending;
});

it("已有会话创建失败时退出加载态并保留可诊断错误", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, chatMessagesAtom, pendingSessionOpenAtom } = await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const failure = new Error("restore failed");
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: {
				autoTitle: vi.fn(),
				create: vi.fn(async () => Promise.reject(failure)),
				openViewer: vi.fn(async () => ({ history: [] })),
				prompt: vi.fn(),
			},
		},
	});
	store.set(activeSessionAtom, { cwd, runtimeId: "runtime-current", sessionPath: firstSessionPath });
	store.set(chatMessagesAtom, []);

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});
	await act(async () => {
		await manager?.openSession(cwd, secondSessionPath, undefined, { interactionId: "open-failed" });
	});

	expect(store.get(pendingSessionOpenAtom)).toBeNull();
	expect(store.get(activeSessionAtom)).toBeNull();
	expect(store.get(chatMessagesAtom).at(-1)).toMatchObject({
		kind: "agent",
		blocks: [expect.objectContaining({ type: "error", text: failure.message })],
	});
	expect(mocks.perfSessionSwitchComplete).toHaveBeenCalledWith("failed", "open-failed");
});

it("只读历史预览失败时回退到 Runtime 历史水合", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, chatMessagesAtom, pendingSessionOpenAtom } = await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async () => ({
			cwd,
			sessionId: "runtime-fallback",
			sessionPath: firstCanonicalPath,
		})),
		// The attach snapshot carries the Runtime history.
		getFullHistory: vi.fn(async () => userHistory("runtime fallback", "fallback-user")),
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async () => firstCanonicalPath),
		getState: vi.fn(async () => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "full-access" as const,
			isStreaming: false,
			messageCount: 1,
			model: null,
			scenario: "project" as const,
		})),
		openViewer: vi.fn(async () => Promise.reject(new Error("preview unavailable"))),
		prompt: vi.fn(),
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach(sessionApi),
		},
	});
	store.set(activeSessionAtom, null);
	store.set(chatMessagesAtom, []);

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});
	await act(async () => {
		await manager?.openSession(cwd, firstSessionPath, undefined, { interactionId: "open-fallback" });
	});

	expect(store.get(activeSessionAtom)?.runtimeId).toBe("runtime-fallback");
	expect(store.get(pendingSessionOpenAtom)).toBeNull();
	// The whole history is mapped when the renderer is idle.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(visibleTexts(store.get(chatMessagesAtom))).toEqual(["runtime fallback"]);
	expect(mocks.perfSessionSwitchMark).toHaveBeenCalledWith("session-preview-history-failed", "open-fallback");
	expect(mocks.perfSessionSwitchComplete).toHaveBeenCalledWith("completed", "open-fallback");
});

// 回归：session.prompt 的 IPC 直到整轮 turn 结束才 resolve。首发派发一旦被 await，
// getState 回填（scenario / activeToolNames / 上下文用量）与 pending 过渡的结束都会
// 被推迟到本轮流式输出之后，期间 scenario=null 会让插件页签与输入栏动作整体消失。
it("新会话首发不等整轮 prompt 跑完就回填会话状态", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, activeToolNamesAtom, chatMessagesAtom, currentScenarioAtom, pendingSessionCreationAtom } =
		await import("@shared/store/atoms");
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	const frames: FrameRequestCallback[] = [];
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback);
		return frames.length;
	});
	// 整轮 turn 尚未结束：onPromptReady 永不 resolve。
	const runningTurn = deferred<void>();
	const onPromptReady = vi.fn(async () => {
		await runningTurn.promise;
	});
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async () => ({ cwd, sessionId: "runtime-new", sessionPath: firstCanonicalPath })),
		getFullHistory: vi.fn(async () => []),
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async () => firstCanonicalPath),
		getState: vi.fn(async () => ({
			activeToolNames: ["read_file"],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "sandbox" as const,
			isStreaming: true,
			messageCount: 0,
			model: null,
			scenario: "conversation" as const,
		})),
		prompt: vi.fn(),
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach(sessionApi),
		},
	});
	store.set(activeSessionAtom, null);
	store.set(chatMessagesAtom, [createConversationUserMessage({ id: "staged-user", text: "design something" })]);
	store.set(currentScenarioAtom, "conversation");
	store.set(activeToolNamesAtom, new Set(["read_file"]));

	function Probe() {
		manager = useSessionManager();
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});

	let opening: Promise<void> | undefined;
	await act(async () => {
		opening = manager?.openSession(cwd, undefined, "sandbox", {
			navigateBeforeCreate: true,
			preserveMessagesBeforeCreate: true,
			onPromptReady,
			interactionId: "interaction-running-turn",
		});
		await Promise.resolve();
	});

	await act(async () => {
		frames.shift()?.(0);
		frames.shift()?.(16);
		await opening;
	});

	expect(onPromptReady).toHaveBeenCalledOnce();
	// 首条 Prompt 仍在跑，但会话状态必须已经回填，插件插槽不能因 scenario=null 消失。
	expect(sessionApi.getState).toHaveBeenCalledWith("runtime-new");
	expect(store.get(currentScenarioAtom)).toBe("conversation");
	expect(store.get(activeToolNamesAtom)).toEqual(new Set(["read_file"]));
	// pending 过渡也不能挂到整轮结束，否则本轮内的后续发送会一直等下去。
	expect(store.get(pendingSessionCreationAtom)).toBeNull();

	runningTurn.resolve(undefined);
});

it("新会话首发在建会话途中被切走时不留下全局忙碌态", { timeout: 10_000 }, async () => {
	const { activeSessionAtom, inputValueAtom, isConversationBusyAtom, pendingSessionSendAtom } = await import(
		"@shared/store/atoms"
	);
	const { useSessionManager } = await import("./useSessionManager");
	const { useNewSessionSend } = await import("../components/new-session/useNewSessionSend");
	const store = getDefaultStore();
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
	const newRuntimeCreated = deferred<{ cwd: string; sessionId: string; sessionPath: string }>();
	// 记录派发到 Runtime 的首条消息；被取代的会话不应收到任何一条。
	const dispatchedPrompts: unknown[][] = [];
	const prompt = async (...args: unknown[]) => {
		dispatchedPrompts.push(args);
	};
	const sessionApi = {
		autoTitle: vi.fn(),
		create: vi.fn(async (config: { sessionPath?: string }) =>
			config.sessionPath === undefined
				? newRuntimeCreated.promise
				: { cwd, sessionId: "runtime-second", sessionPath: secondSessionPath },
		),
		getFullHistory: vi.fn(async () => userHistory("older", "entry-1")),
		getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
		getSessionPath: vi.fn(async () => secondSessionPath),
		openViewer: vi.fn(async () => ({ history: userHistory("older", "entry-1") })),
		getState: vi.fn(async () => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "full-access" as const,
			isStreaming: false,
			messageCount: 1,
			model: null,
			scenario: "project" as const,
		})),
		prompt,
		subscribe: vi.fn(async () => vi.fn()),
		updateSettings: vi.fn(async () => undefined),
	};
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn() },
			dialog: { persistImages: vi.fn() },
			session: withSessionAttach(sessionApi),
		},
	});
	store.set(activeSessionAtom, null);
	store.set(pendingSessionSendAtom, null);
	store.set(inputValueAtom, "hello");

	let send: ((text?: string) => Promise<void>) | undefined;
	function Probe() {
		manager = useSessionManager();
		const newSession = useNewSessionSend({
			cwd,
			executionMode: "full-access",
			openSession: manager.openSession,
			sendMessage: manager.sendMessage,
		});
		send = newSession.send;
		return null;
	}

	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});

	let sending: Promise<void> | undefined;
	await act(async () => {
		sending = send?.();
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	// 建会话已在途：首发挂起，还没有任何消息派发出去。
	expect(store.get(pendingSessionSendAtom)).not.toBeNull();
	expect(dispatchedPrompts).toEqual([]);

	// 用户在 session.create 返回前切到另一个已有会话。
	await act(async () => {
		await manager?.openSession(cwd, secondSessionPath);
	});
	await act(async () => {
		newRuntimeCreated.resolve({ cwd, sessionId: "runtime-new", sessionPath: firstCanonicalPath });
		await sending;
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

	expect(store.get(activeSessionAtom)?.runtimeId).toBe("runtime-second");
	expect(store.get(pendingSessionSendAtom)).toBeNull();
	expect(store.get(isConversationBusyAtom)).toBe(false);
	// 首条消息不会派发到被取代的 Runtime，也不会写进切到的会话的输入框。
	expect(dispatchedPrompts).toEqual([]);
	expect(store.get(inputValueAtom)).toBe("");
});
