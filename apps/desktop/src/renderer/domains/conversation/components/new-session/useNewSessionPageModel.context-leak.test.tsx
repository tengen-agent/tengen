// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSessionAttach } from "../../hooks/session-attach.fixture";

const mocks = vi.hoisted(() => ({
	applyLocalRename: vi.fn(),
	createProject: vi.fn(),
	ensureLocalSession: vi.fn(),
	loadSessions: vi.fn(async () => undefined),
	navigate: vi.fn(async () => undefined),
	perfSessionSwitchBegin: vi.fn(() => "00000000-0000-4000-8000-000000000001"),
	perfSessionSwitchComplete: vi.fn(),
	perfSessionSwitchMark: vi.fn(),
	prompt: vi.fn(async () => undefined),
	search: {} as { cwd?: string; target?: string },
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.navigate,
	useSearch: () => mocks.search,
}));

vi.mock("@domains/project/hooks/useProjects", () => ({
	useProjectActions: () => ({
		applyLocalRename: mocks.applyLocalRename,
		createProject: mocks.createProject,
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

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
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

vi.mock("../../services/context-composition-cache", () => ({
	clearCachedContextComposition: vi.fn(),
	resolveSessionContextComposition: () => undefined,
	writeCachedContextComposition: vi.fn(),
}));

vi.mock("../../hooks/useSkillList", () => ({
	useSkillList: () => ({ items: [] }),
}));

vi.mock("./project-selector/useNewSessionProjectSelection", () => ({
	useNewSessionProjectSelection: (cwd: string) => ({
		activityPanelCwd: cwd,
		applyCreatedProject: vi.fn(),
		contextCwd: cwd,
		options: [],
		selectPendingProject: vi.fn(),
		selectProject: vi.fn(),
		selection: null,
		takenNames: [],
	}),
}));

vi.mock("./useNewSessionActivityPanel", () => ({
	useNewSessionActivityPanel: () => ({ open: false, toggle: vi.fn() }),
}));

vi.mock("./useNewSessionHeroEntry", () => ({
	useNewSessionHeroEntry: () => ({ mounted: true, avatarAutoplay: false }),
}));

vi.mock("./useNewSessionTargetIdentity", () => ({
	useNewSessionTargetIdentity: () => null,
}));

vi.mock("./useNewSessionContextBlock", () => ({
	useNewSessionContextBlock: () => ({ contexts: [], renderContext: () => null }),
}));

vi.mock("./useNewSessionTeamDraft", () => ({
	useNewSessionTeamDraft: () => ({ model: null, actions: null, loading: false, error: null, send: vi.fn() }),
}));

vi.mock("./useShortViewport", () => ({
	useShortViewport: () => false,
}));

function installStorage(): void {
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		clear: () => values.clear(),
		getItem: (key: string) => values.get(key) ?? null,
		removeItem: (key: string) => void values.delete(key),
		setItem: (key: string, value: string) => void values.set(key, value),
	});
}

const cwd = "C:\\workspace";
const sessionAPath = "C:\\sessions\\a.jsonl";

describe("useNewSessionPageModel context leak prevention", () => {
	beforeEach(() => {
		installStorage();
		vi.resetModules();
		vi.clearAllMocks();
		mocks.search = { cwd: encodeURIComponent(cwd) };
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("进入新会话页后拆除旧会话订阅，旧会话在后台发出的 60% 上下文事件不得污染新会话页", async () => {
		const { activeSessionAtom, chatMessagesAtom, contextUsageAtom, defaultConversationCwdAtom } = await import(
			"@shared/store/atoms"
		);
		const { useSessionManager } = await import("../../hooks/useSessionManager");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		const store = getDefaultStore();
		store.set(defaultConversationCwdAtom, cwd);
		store.set(activeSessionAtom, null);
		store.set(contextUsageAtom, null);
		store.set(chatMessagesAtom, []);

		const handlers = new Map<string, (event: unknown) => void>();
		const retainedHandlers = new Map<string, (event: unknown) => void>();
		const sessionApi = {
			autoTitle: vi.fn(),
			create: vi.fn(async () => ({ cwd, sessionId: "runtime-a", sessionPath: sessionAPath })),
			getFullHistory: vi.fn(async () => []),
			openViewer: vi.fn(async () => ({ history: [] })),
			getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
			getSessionPath: vi.fn(async () => sessionAPath),
			getState: vi.fn(async () => ({
				activeToolNames: ["read"],
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
				executionMode: "full-access" as const,
				isStreaming: true,
				messageCount: 4,
				model: null,
				scenario: "project" as const,
			})),
			prompt: mocks.prompt,
			subscribe: vi.fn(async (sessionId: string, handler: (event: unknown) => void) => {
				handlers.set(sessionId, handler);
				retainedHandlers.set(sessionId, handler);
				return () => {
					if (handlers.get(sessionId) === handler) handlers.delete(sessionId);
				};
			}),
			updateSettings: vi.fn(async () => undefined),
		};

		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: {
				batchTasks: { resumeTaskWithText: vi.fn() },
				config: { get: vi.fn(async () => ({})) },
				dialog: { persistImages: vi.fn() },
				session: withSessionAttach(sessionApi),
				window: {
					isAlwaysOnTop: vi.fn(async () => false),
					toggleAlwaysOnTop: vi.fn(async () => false),
				},
			},
		});

		const managerHook = renderHook(() => useSessionManager());

		await act(async () => {
			await managerHook.result.current.openSession(cwd, sessionAPath);
		});
		expect(store.get(contextUsageAtom)).toMatchObject({ percent: 60, contextTokens: 60_000, contextWindow: 100_000 });
		expect(handlers.has("runtime-a")).toBe(true);

		// 用户从仍在运行的旧会话 A 切到新会话页。
		const newSessionHook = renderHook(() => useNewSessionPageModel());

		expect(store.get(activeSessionAtom)).toBeNull();
		expect(store.get(contextUsageAtom)).toBeNull();
		expect(handlers.has("runtime-a")).toBe(false);

		// 即使在取消订阅前已有旧会话 A 的尾事件投递到回调，也不得回写 60% 到新会话页。
		const staleHandler = retainedHandlers.get("runtime-a");
		act(() => {
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "session.context.state",
				sessionId: "runtime-a",
				eventId: "event-ctx-1",
				timestamp: 1,
				source: "runtime-core",
				state: {
					sessionId: "runtime-a",
					revision: 2,
					usage: { percent: 60, tokens: 60_000, contextWindow: 100_000 },
					compaction: { status: "idle", eligibility: { status: "eligible" } },
				},
			});
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "usage.update",
				sessionId: "runtime-a",
				eventId: "event-usage-1",
				timestamp: 2,
				source: "runtime-core",
				input: 60_000,
				output: 500,
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
			});
			staleHandler?.({
				schemaVersion: 1,
				channel: "runtime",
				type: "tool.start",
				sessionId: "runtime-a",
				eventId: "event-tool-1",
				timestamp: 3,
				source: "runtime-core",
				toolCallId: "call-a",
				toolName: "read",
				args: {},
				startedAt: 3,
			});
		});

		expect(store.get(contextUsageAtom)).toBeNull();
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(store.get(chatMessagesAtom)).toEqual([]);

		newSessionHook.unmount();
		managerHook.unmount();
	});

	it("旧会话 A 的 getState 尚在飞行时切到新会话页，A 晚到的水合结果不得回写 60% 上下文", async () => {
		const { activeSessionAtom, contextUsageAtom, defaultConversationCwdAtom } = await import("@shared/store/atoms");
		const { useSessionManager } = await import("../../hooks/useSessionManager");
		const { useNewSessionPageModel } = await import("./useNewSessionPageModel");
		const store = getDefaultStore();
		store.set(defaultConversationCwdAtom, cwd);
		store.set(activeSessionAtom, null);
		store.set(contextUsageAtom, null);

		let resolveState: ((value: unknown) => void) | undefined;
		let notifyGetStateEntered: (() => void) | undefined;
		const getStateEntered = new Promise<void>((resolve) => {
			notifyGetStateEntered = resolve;
		});
		const handlers = new Map<string, (event: unknown) => void>();
		const sessionApi = {
			autoTitle: vi.fn(),
			create: vi.fn(async () => ({ cwd, sessionId: "runtime-a", sessionPath: sessionAPath })),
			getFullHistory: vi.fn(async () => []),
			openViewer: vi.fn(async () => ({ history: [] })),
			getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
			getSessionPath: vi.fn(async () => sessionAPath),
			getState: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveState = resolve;
						notifyGetStateEntered?.();
					}),
			),
			prompt: mocks.prompt,
			subscribe: vi.fn(async (sessionId: string, handler: (event: unknown) => void) => {
				handlers.set(sessionId, handler);
				return () => {
					if (handlers.get(sessionId) === handler) handlers.delete(sessionId);
				};
			}),
			updateSettings: vi.fn(async () => undefined),
		};

		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: {
				batchTasks: { resumeTaskWithText: vi.fn() },
				config: { get: vi.fn(async () => ({})) },
				dialog: { persistImages: vi.fn() },
				session: withSessionAttach(sessionApi),
				window: {
					isAlwaysOnTop: vi.fn(async () => false),
					toggleAlwaysOnTop: vi.fn(async () => false),
				},
			},
		});

		const managerHook = renderHook(() => useSessionManager());

		let openPromise: Promise<void> | undefined;
		await act(async () => {
			openPromise = managerHook.result.current.openSession(cwd, sessionAPath);
			await getStateEntered;
		});
		expect(resolveState).toBeDefined();

		// A 的 getState 尚未返回时，用户点击新建会话进入 NewSessionPage。
		const newSessionHook = renderHook(() => useNewSessionPageModel());

		await act(async () => {
			resolveState?.({
				activeToolNames: ["read"],
				contextPercent: 60,
				contextTokens: 60_000,
				contextWindow: 100_000,
				executionMode: "full-access" as const,
				isStreaming: false,
				messageCount: 4,
				model: null,
				scenario: "project" as const,
			});
			await openPromise;
		});

		expect(store.get(contextUsageAtom)).toBeNull();
		expect(store.get(activeSessionAtom)).toBeNull();
		expect(handlers.has("runtime-a")).toBe(false);

		newSessionHook.unmount();
		managerHook.unmount();
	});
});
