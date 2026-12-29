// @vitest-environment jsdom

import type { OpenSessionOptions, SendMessageOptions, SessionExecutionMode } from "@shared/store/atoms";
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
	prompt: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ status: "completed" })),
}));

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

vi.mock("../services/context-composition-cache", () => ({
	resolveSessionContextComposition: () => undefined,
	writeCachedContextComposition: vi.fn(),
}));

interface SessionManagerProbe {
	sendMessage(
		overrideText?: string,
		options?: SendMessageOptions,
	): Promise<{ status: "sent" | "queued" | "failed"; error?: { message: string }; queueItemId?: string } | undefined>;
	openSession(
		cwd: string,
		sessionPath?: string,
		executionMode?: SessionExecutionMode,
		options?: OpenSessionOptions,
	): Promise<void>;
	abortMessage(): Promise<void>;
	sendQueuedNow(runtimeId: string, id: string): Promise<void>;
}

type SessionEventHandler = (event: unknown) => void;

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
	let resolvePromise: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: (value) => resolvePromise?.(value) };
}

function assistantTextDelta(base: Record<string, unknown>, turnId: string, delta: string, sequence: number) {
	return {
		...base,
		eventId: `assistant-${sequence}`,
		sequence,
		channel: "assistant",
		source: "agent",
		turnId,
		modelCallIndex: 0,
		type: "text_delta",
		contentIndex: 0,
		delta,
		partial: { role: "assistant", content: [{ type: "text", text: delta }] },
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

const cwd = "/workspace";
const sessionPath = "/sessions/first.conversation.jsonl";
const runtimeId = "runtime-queue";

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let manager: SessionManagerProbe | null = null;

beforeEach(() => {
	installStorage();
	vi.resetModules();
	vi.clearAllMocks();
	mocks.prompt.mockImplementation(async () => ({ status: "completed" }));
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.append(container);
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			batchTasks: { resumeTaskWithText: vi.fn() },
			config: { get: vi.fn(async () => ({})) },
			dialog: { persistImages: vi.fn(async () => []) },
			session: withSessionAttach({
				abort: vi.fn(async () => undefined),
				autoTitle: vi.fn(),
				getFullHistory: vi.fn(async () => []),
				openViewer: vi.fn(async () => ({ history: [] })),
				getQueueState: vi.fn(async () => ({ paused: false, entries: [] })),
				prompt: mocks.prompt,
				replaceLastUserMessage: vi.fn(async () => ({ leafId: null })),
				subscribe: vi.fn(async () => vi.fn()),
			}),
		},
	});
});

afterEach(async () => {
	await act(async () => {
		await Promise.resolve();
		root?.unmount();
	});
	container?.remove();
	root = null;
	container = null;
	manager = null;
	vi.unstubAllGlobals();
});

async function mount(input: string, streaming: boolean): Promise<ReturnType<typeof getDefaultStore>> {
	const { activeSessionAtom, activeSessionStreamingAtom, chatMessagesAtom, inputValueAtom } = await import(
		"@shared/store/atoms"
	);
	const { useSessionManager } = await import("./useSessionManager");
	const store = getDefaultStore();
	store.set(activeSessionAtom, { cwd, runtimeId, sessionPath });
	store.set(chatMessagesAtom, []);
	store.set(inputValueAtom, input);
	store.set(activeSessionStreamingAtom, streaming);

	function Probe() {
		manager = useSessionManager();
		return null;
	}
	await act(async () => {
		root = createRoot(container as HTMLDivElement);
		root.render(createElement(Probe));
	});
	return store;
}

it("新会话在订阅建立后立即发送，不等待空历史与状态水合", { timeout: 30_000 }, async () => {
	const state = deferred<{
		activeToolNames: never[];
		contextPercent: null;
		contextWindow: number;
		executionMode: "sandbox";
		isStreaming: boolean;
		messageCount: number;
		model: null;
		scenario: "project";
	}>();
	let stateResolved = false;
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	const getFullHistory = vi.fn(async () => []);
	sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
	sessionApi.getFullHistory = getFullHistory;
	sessionApi.getSessionPath = vi.fn(async () => sessionPath);
	sessionApi.getState = vi.fn(() => state.promise);
	sessionApi.updateSettings = vi.fn(async () => undefined);
	mocks.prompt.mockImplementation(async () => {
		// getState 只能由 prompt 触发后释放；若 opener 仍等待状态水合，这个测试会超时。
		expect(stateResolved).toBe(false);
		stateResolved = true;
		state.resolve({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "sandbox",
			isStreaming: true,
			messageCount: 1,
			model: null,
			scenario: "project",
		});
		return { status: "completed" };
	});
	const store = await mount("立即发送", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");

	// A new session's attach snapshot is empty and arrives with the subscription.
	sessionApi.attach = vi.fn(async (_sessionId: string, handlers: { onSnapshot: (snapshot: unknown) => void }) => {
		handlers.onSnapshot({ history: [] });
		return vi.fn();
	});
	await act(async () => {
		await manager?.openSession(cwd, undefined, "sandbox", {
			onPromptReady: () => {
				void manager?.sendMessage();
			},
		});
	});

	expect(mocks.prompt).toHaveBeenCalledOnce();
	expect(stateResolved).toBe(true);
	expect(sessionApi.attach).toHaveBeenCalledOnce();
	expect(getFullHistory).not.toHaveBeenCalled();
	expect(store.get(chatMessagesAtom).some((message) => message.kind === "user" && message.text === "立即发送")).toBe(
		true,
	);
});

it("新会话首条消息的 prompt 被主进程拒绝时退出流式态，停止按钮不再卡住", { timeout: 30_000 }, async () => {
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
	sessionApi.getSessionPath = vi.fn(async () => sessionPath);
	sessionApi.getState = vi.fn(async () => ({
		activeToolNames: [],
		contextPercent: null,
		contextWindow: 128_000,
		executionMode: "sandbox",
		isStreaming: false,
		messageCount: 0,
		model: null,
		scenario: "project",
	}));
	sessionApi.updateSettings = vi.fn(async () => undefined);
	// 模型不在目录里时 RuntimeHost.prompt 同步抛错，IPC 以 reject 返回，不会有 turn 开始。
	mocks.prompt.mockImplementation(async () => {
		throw new Error(
			"Error invoking remote method 'tengen:session:prompt': AIError: Model tengen-go/gone is not available",
		);
	});
	const store = await mount("发不出去", false);
	const { activeSessionStreamingAtom } = await import("@shared/store/atoms");
	// 与 useNewSessionSend 一致：先暂存首条消息，prompt-ready 时带着暂存输入发送。
	const { stageNewSessionSend } = await import("../services/staged-new-session-send");
	const stagedInput = stageNewSessionSend(undefined, "interaction-rejected");

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		await manager?.openSession(cwd, undefined, "sandbox", {
			onPromptReady: () => {
				void manager?.sendMessage(undefined, { stagedInput: stagedInput ?? undefined }).then((value) => {
					result = value;
				});
			},
		});
	});
	await act(async () => {
		await vi.waitFor(() => expect(result?.status).toBe("failed"));
	});

	expect(store.get(activeSessionStreamingAtom)).toBe(false);
});

it.each(["读取截图", "保存图片"])(
	"%s期间添加图片时，保留完整草稿供用户重新发送",
	{ timeout: 30_000 },
	async (phase) => {
		const store = await mount("检查页面", false);
		const { attachedImagesAtom, browserCapturesAtom, chatMessagesAtom, inputValueAtom, modelSupportsImagesAtom } =
			await import("@shared/store/atoms");
		const captures = [
			{
				version: 1 as const,
				id: "capture-edit",
				imagePath: "/cache/selection.png",
				url: "https://example.test/",
				title: "Example",
				mode: "region" as const,
				width: 100,
				height: 100,
				viewport: { width: 100, height: 100 },
				rect: { x: 0, y: 0, width: 20, height: 20 },
				note: "check this",
			},
		];
		const image = { id: "pasted", data: "aW1n", mimeType: "image/png", name: "pasted.png" };
		const existingImages = phase === "保存图片" ? [{ ...image, id: "initial" }] : [];
		await act(async () => {
			store.set(attachedImagesAtom, existingImages);
			store.set(browserCapturesAtom, captures);
			store.set(modelSupportsImagesAtom, true);
		});
		const started = deferred<void>();
		const release = deferred<void>();
		const waitForEdit = async () => {
			started.resolve(undefined);
			await release.promise;
		};
		vi.stubGlobal("fetch", async () => {
			if (phase === "读取截图") await waitForEdit();
			return { ok: true, blob: async () => new Blob(["png"]) };
		});
		vi.mocked(window.tengen.dialog.persistImages).mockImplementation(async () => {
			if (phase === "保存图片") await waitForEdit();
			return [];
		});
		await act(async () => {
			const pendingSend = manager!.sendMessage();
			await started.promise;
			store.set(attachedImagesAtom, [...existingImages, image]);
			release.resolve(undefined);
			await pendingSend;
		});
		expect(store.get(attachedImagesAtom)).toEqual([...existingImages, image]);
		expect(store.get(browserCapturesAtom)).toEqual(captures);
		expect(store.get(inputValueAtom)).toBe("检查页面");
		expect(store.get(chatMessagesAtom)).toEqual([]);
	},
);

it("新会话截图读取失败时把正文和截图恢复到已切换的会话草稿", { timeout: 30_000 }, async () => {
	const store = await mount("检查这个页面", false);
	const {
		activeInputDraftKeyAtom,
		activeSessionStreamingAtom,
		browserCapturesAtom,
		claimNewSessionInputDraft,
		inputValueAtom,
		modelSupportsImagesAtom,
		newSessionInputDraftKey,
		pendingSessionSendAtom,
	} = await import("@shared/store/atoms");
	const { stageNewSessionSend } = await import("../services/staged-new-session-send");
	const draftKey = newSessionInputDraftKey(cwd);
	store.set(activeInputDraftKeyAtom, draftKey);
	const capture = {
		version: 1 as const,
		id: "capture-1",
		imagePath: "/cache/capture-1.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 600,
		height: 400,
		viewport: { width: 600, height: 400 },
		rect: { x: 10, y: 20, width: 100, height: 80 },
		note: "",
	};
	store.set(browserCapturesAtom, [capture]);
	store.set(modelSupportsImagesAtom, true);
	const stagedInput = stageNewSessionSend(undefined, "capture-read-failure");
	if (!stagedInput) throw new Error("New-session send should have been staged");
	claimNewSessionInputDraft(sessionPath, draftKey);
	store.set(pendingSessionSendAtom, {
		messageId: stagedInput.optimisticMessage.id,
		interactionId: "capture-read-failure",
	});
	store.set(activeSessionStreamingAtom, true);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 404 })),
	);

	await act(async () => {
		await manager?.sendMessage(undefined, {
			stagedInput,
			stagedInputOrigin: "new-session",
		});
	});

	expect(store.get(activeInputDraftKeyAtom)).toBe(sessionPath);
	expect(store.get(inputValueAtom)).toBe("检查这个页面");
	expect(store.get(browserCapturesAtom)).toEqual([capture]);
	expect(store.get(pendingSessionSendAtom)).toBeNull();
	expect(store.get(activeSessionStreamingAtom)).toBe(false);
});

it.each([false, true])("截图准备期间保护新输入并在所属会话恢复（切走：%s）", async (switchAway) => {
	const store = await mount("检查这个页面", false);
	const {
		activeInputDraftKeyAtom,
		browserCapturesAtom,
		claimNewSessionInputDraft,
		inputSegmentsAtom,
		activeSessionAtom,
		switchSessionInputDraftScope,
		inputValueAtom,
		modelSupportsImagesAtom,
		newSessionInputDraftKey,
	} = await import("@shared/store/atoms");
	const { stageNewSessionSend } = await import("../services/staged-new-session-send");
	const capture = {
		version: 1 as const,
		id: "capture-racing",
		imagePath: "/cache/capture-racing.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 600,
		height: 400,
		viewport: { width: 600, height: 400 },
		rect: { x: 10, y: 20, width: 100, height: 80 },
		note: "original note",
	};
	const response = deferred<Response>();
	const fetchStarted = deferred<void>();
	vi.stubGlobal("fetch", () => {
		fetchStarted.resolve(undefined);
		return response.promise;
	});
	const draftKey = newSessionInputDraftKey(cwd);
	store.set(activeInputDraftKeyAtom, draftKey);
	store.set(browserCapturesAtom, [capture]);
	store.set(modelSupportsImagesAtom, true);
	const stagedInput = stageNewSessionSend(undefined, "capture-edit-during-load");
	if (!stagedInput) throw new Error("New-session send should have been staged");
	claimNewSessionInputDraft(sessionPath, draftKey);
	const send = manager?.sendMessage(undefined, { stagedInput, stagedInputOrigin: "new-session" });
	await fetchStarted.promise;
	store.set(inputValueAtom, "newer text");
	store.set(inputSegmentsAtom, [{ kind: "text", text: "newer text" }]);
	if (switchAway) {
		switchSessionInputDraftScope("other-session");
		store.set(activeSessionAtom, { cwd, runtimeId: "other-runtime", sessionPath: "other-session" });
	}
	response.resolve(new Response(null, { status: 404 }));

	await act(async () => {
		await send;
	});

	if (switchAway) {
		expect(store.get(inputValueAtom)).toBe("");
		switchSessionInputDraftScope(draftKey);
		expect(store.get(browserCapturesAtom)).toEqual([]);
		switchSessionInputDraftScope(sessionPath);
	}
	expect(store.get(inputValueAtom)).toBe("newer text");
	expect(store.get(browserCapturesAtom)).toEqual([]);
});

async function pauseBatchTask(store: ReturnType<typeof getDefaultStore>): Promise<void> {
	const { batchProjectsAtom } = await import("@shared/store/atoms");
	await act(async () => {
		store.set(batchProjectsAtom, [
			{
				id: "project-1",
				name: "Batch",
				prompt: "",
				concurrency: 1,
				tasks: [
					{
						id: "task-1",
						name: "Task",
						cwd,
						sourcePath: "",
						status: "paused",
						sessionId: runtimeId,
						createdAt: 0,
						updatedAt: 0,
					},
				],
				createdAt: 0,
				updatedAt: 0,
			},
		]);
	});
}

it("暂停批任务未投递时只重新向原调度器提交一次，接收后撤销本地失败气泡", async () => {
	const store = await mount("继续编辑", false);
	const { chatMessagesAtom, inputValueAtom } = await import("@shared/store/atoms");
	const { failedPromptResendAtom } = await import("./failed-prompt-resend");
	await pauseBatchTask(store);
	const resume = vi.mocked(window.tengen.batchTasks.resumeTaskWithText);
	resume.mockRejectedValueOnce(new Error("调度器拒绝"));
	await act(async () => {
		await manager?.sendMessage();
	});
	expect(store.get(chatMessagesAtom)).toMatchObject([
		{ deliveryPhase: "failed" },
		{ blocks: [{ text: "调度器拒绝" }] },
	]);
	store.set(inputValueAtom, "别的草稿");
	await act(async () => store.get(failedPromptResendAtom)?.resend());
	expect(resume.mock.calls).toEqual([
		["project-1", "task-1", "继续编辑"],
		["project-1", "task-1", "继续编辑"],
	]);
	expect(store.get(chatMessagesAtom)).toEqual([]);
	expect(store.get(failedPromptResendAtom)).toBeNull();
	expect(store.get(inputValueAtom)).toBe("别的草稿");
});

it("暂停批任务不续跑无法承载的截图，并保留带备注的编辑器草稿", async () => {
	const store = await mount("检查这个页面", false);
	const { browserCapturesAtom, chatMessagesAtom, inputValueAtom, modelSupportsImagesAtom } = await import(
		"@shared/store/atoms"
	);
	const capture = {
		version: 1 as const,
		id: "capture-paused",
		imagePath: "/cache/capture-paused.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 600,
		height: 400,
		viewport: { width: 600, height: 400 },
		rect: { x: 10, y: 20, width: 100, height: 80 },
		note: "关注右上角的错误提示",
	};
	await pauseBatchTask(store);
	store.set(browserCapturesAtom, [capture]);
	store.set(modelSupportsImagesAtom, false);

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		result = await manager?.sendMessage();
	});

	expect(result?.status).toBe("failed");
	expect(store.get(inputValueAtom)).toBe("检查这个页面");
	expect(store.get(browserCapturesAtom)).toEqual([capture]);
	expect(store.get(chatMessagesAtom).at(-1)).toMatchObject({
		kind: "user",
		deliveryPhase: "failed",
		browserCaptures: [capture],
	});
	await act(async () => {
		await manager?.sendMessage("continue");
	});
	expect(vi.mocked(window.tengen.batchTasks.resumeTaskWithText).mock.calls).toEqual([
		["project-1", "task-1", "continue"],
	]);
	expect(store.get(inputValueAtom)).toBe("检查这个页面");
	expect(store.get(browserCapturesAtom)).toEqual([capture]);
});

it("截图准备锁在 prompt 开始后释放，允许同一会话提交下一条截图", async () => {
	const store = await mount("第一条", false);
	const { browserCapturesAtom, inputValueAtom, inputSegmentsAtom, modelSupportsImagesAtom } = await import(
		"@shared/store/atoms"
	);
	const capture = {
		version: 1 as const,
		id: "capture-lock",
		imagePath: "/cache/capture-lock.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 600,
		height: 400,
		viewport: { width: 600, height: 400 },
		rect: { x: 10, y: 20, width: 100, height: 80 },
		note: "note",
	};
	const firstPrompt = deferred<unknown>();
	const firstPromptStarted = deferred<void>();
	let promptCount = 0;
	mocks.prompt.mockImplementation(async () => {
		promptCount += 1;
		if (promptCount === 1) {
			firstPromptStarted.resolve(undefined);
			return firstPrompt.promise;
		}
		return { status: "completed" };
	});
	store.set(browserCapturesAtom, [capture]);
	store.set(modelSupportsImagesAtom, true);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array([1])]) })),
	);

	let firstSend: Promise<unknown>;
	firstSend = manager?.sendMessage() ?? Promise.resolve();
	await firstPromptStarted.promise;
	store.set(inputValueAtom, "第二条");
	store.set(inputSegmentsAtom, [{ kind: "text", text: "第二条" }]);
	store.set(browserCapturesAtom, [{ ...capture, id: "capture-second", note: "second" }]);

	let secondResult: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		secondResult = await manager?.sendMessage();
	});

	expect(secondResult).toEqual({ status: "sent" });
	firstPrompt.resolve({ status: "completed" });
	await act(async () => {
		await firstSend;
	});
});

it(
	"streaming 中发送：带 streamingBehavior=followUp 直发 kernel，收 queued 回执且不加乐观气泡",
	{ timeout: 10_000 },
	async () => {
		mocks.prompt.mockImplementation(async () => ({ status: "queued", pendingCount: 1, queueItemId: "q-1" }));
		const store = await mount("排队消息", true);
		const { chatMessagesAtom, inputValueAtom } = await import("@shared/store/atoms");

		let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
		await act(async () => {
			result = await manager?.sendMessage();
		});

		expect(mocks.prompt).toHaveBeenCalledTimes(1);
		const [, request] = mocks.prompt.mock.calls[0] as unknown as [
			string,
			{ messageId: string; text: string; streamingBehavior?: string },
		];
		expect(request.streamingBehavior).toBe("followUp");
		expect(request.text).toBe("排队消息");
		expect(result).toEqual({ status: "queued", queueItemId: "q-1" });
		// 排队消息不上屏：待消费时由 durable message.appended 事实上屏。
		expect(store.get(chatMessagesAtom)).toEqual([]);
		const { conversationFeedAtom } = await import("@shared/store/atoms");
		expect(store.get(conversationFeedAtom).queuedUsers.find((user) => user.id === request.messageId)).toMatchObject({
			id: request.messageId,
			text: "排队消息",
			inputSegments: [{ kind: "text", text: "排队消息" }],
		});
		// 入队语义下输入框仍然清空。
		expect(store.get(inputValueAtom)).toBe("");
	},
);

it("失步竞态：以为空闲实则已在跑（回执 queued）时撤掉抢先的乐观气泡", async () => {
	mocks.prompt.mockImplementation(async () => ({ status: "queued", pendingCount: 1, queueItemId: "q-2" }));
	const store = await mount("竞态消息", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");

	await act(async () => {
		await manager?.sendMessage();
	});

	expect(store.get(chatMessagesAtom).filter((message) => message.kind === "user")).toEqual([]);
});

it.each(["followUp", "promoted"])("排队消息（%s）：第二条回复开新气泡、排在补出的用户气泡之后", async (mode) => {
	const promoted = mode === "promoted";
	const snapshot = deferred<{ paused: boolean; entries: never[] }>();
	let eventHandler: SessionEventHandler | undefined;
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	if (promoted) sessionApi.getQueueState = () => snapshot.promise;
	sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
	sessionApi.getSessionPath = vi.fn(async () => sessionPath);
	sessionApi.getState = vi.fn(async () => ({
		activeToolNames: [],
		contextPercent: null,
		contextWindow: 128_000,
		executionMode: "full-access",
		isStreaming: true,
		messageCount: 0,
		model: null,
		scenario: "project",
	}));
	sessionApi.subscribe = vi.fn(async (_sessionId: string, handler: SessionEventHandler) => {
		eventHandler = handler;
		return vi.fn();
	});
	const store = await mount("", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");
	await act(async () => {
		await manager?.openSession(cwd, sessionPath);
	});
	if (!eventHandler) throw new Error("subscribe handler not captured");
	const emit = (event: unknown): void => {
		act(() => eventHandler?.(event));
	};
	const base = { schemaVersion: 1, sessionId: runtimeId, eventId: "e", timestamp: Date.now(), source: "runtime-core" };

	emit({ ...base, type: "conversation.turn.started", turnId: "turn-a" });
	emit({
		...base,
		type: "conversation.message.appended",
		turnId: "turn-a",
		messageId: "user-a",
		message: { role: "user", content: "第一条消息", timestamp: base.timestamp },
	});
	// 打开已有会话时历史映射可能被推迟；等首条消息可见，避免对空列表断言。
	await act(async () => {
		await vi.waitFor(() =>
			expect(store.get(chatMessagesAtom)[0]).toMatchObject({ kind: "user", text: "第一条消息" }),
		);
	});
	emit(assistantTextDelta(base, "turn-a", "回答一", 1));
	emit({
		...base,
		type: "queue.changed",
		paused: false,
		entries: [{ id: "q-2", behavior: "followUp", displayText: "第二条消息" }],
		snapshot: {},
	});
	const replyTurn = promoted ? "turn-a" : "turn-b";
	if (promoted) {
		const { messageQueueBySessionAtom } = await import("@shared/store/message-queue-atoms");
		sessionApi.sendQueuedMessageNow = async (session: string, id: string) => {
			if (session !== runtimeId || id !== "q-2") return "missing";
			emit({
				...base,
				type: "queue.changed",
				paused: false,
				entries: [{ id, behavior: "followUp", displayText: "第二条消息", pendingAtCheckpoint: true }],
				snapshot: {},
			});
			return "promoted";
		};
		await act(async () => manager?.sendQueuedNow(runtimeId, "q-2"));
		await act(async () => snapshot.resolve({ paused: false, entries: [] }));
		expect(store.get(messageQueueBySessionAtom).get(runtimeId)?.[0]?.pendingAtCheckpoint).toBe(true);
		expect(store.get(chatMessagesAtom).filter((message) => message.kind === "user")).toHaveLength(1);
	}
	emit({ ...base, type: "queue.changed", paused: false, entries: [], snapshot: {} });
	if (!promoted) emit({ ...base, type: "conversation.turn.started", turnId: replyTurn });
	emit({
		...base,
		type: "conversation.message.appended",
		turnId: replyTurn,
		messageId: "user-b",
		message: { role: "user", content: "第二条消息", timestamp: base.timestamp },
	});
	emit(assistantTextDelta(base, replyTurn, "回答二", 2));
	// 使用后续非增量事件冲刷流式缓冲，无需猜测刷新时间。
	emit({
		...base,
		type: "conversation.message.appended",
		turnId: replyTurn,
		messageId: "answer",
		message: { role: "assistant", content: [{ type: "text", text: "回答二" }] },
	});

	const shape = store
		.get(chatMessagesAtom)
		.flatMap((message) =>
			message.kind !== "event" && (message.text?.length ?? 0) > 0 ? [[message.role, message.text]] : [],
		);
	expect(shape).toEqual([
		["user", "第一条消息"],
		["assistant", "回答一"],
		["user", "第二条消息"],
		["assistant", "回答二"],
	]);
});

it("强制中断后再立即发送：上一回合已 streaming 的部分回复保留，不被吞掉", async () => {
	let eventHandler: SessionEventHandler | undefined;
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
	sessionApi.getSessionPath = vi.fn(async () => sessionPath);
	sessionApi.getState = vi.fn(async () => ({
		activeToolNames: [],
		contextPercent: null,
		contextWindow: 128_000,
		executionMode: "full-access",
		isStreaming: true,
		messageCount: 0,
		model: null,
		scenario: "project",
	}));
	sessionApi.subscribe = vi.fn(async (_sessionId: string, handler: SessionEventHandler) => {
		eventHandler = handler;
		return vi.fn();
	});
	sessionApi.sendQueuedMessageNow = vi.fn(async () => "started");
	const currentRequest = new AbortController();
	sessionApi.requestStopAtCheckpoint = async (id: string, turn: string) =>
		id === runtimeId && turn === "turn-a" ? "requested" : "stale";
	sessionApi.abort = async (id: string, turn: string) => {
		if (id === runtimeId && turn === "turn-a") currentRequest.abort();
	};
	// 历史随流程推进：打开会话时只有第一条用户消息；新回合结束后才是完整 canonical
	// （U1、被打断的部分回复 stopReason=aborted、U2、回复二）。
	const historyRef: { current: unknown[] } = {
		current: [{ type: "message", entryId: "e-u1", message: { role: "user", content: "第一条" } }],
	};
	sessionApi.getFullHistory = vi.fn(async () => historyRef.current);
	const canonicalAfterInterrupt = [
		{
			type: "message",
			entryId: "e-u1",
			messageId: "e-u1",
			turnId: "turn-a",
			message: { role: "user", content: "第一条" },
		},
		{
			type: "message",
			entryId: "e-a1",
			turnId: "turn-a",
			message: { role: "assistant", content: [{ type: "text", text: "部分回复" }], stopReason: "aborted" },
		},
		{
			type: "message",
			entryId: "e-u2",
			messageId: "e-u2",
			turnId: "turn-b",
			message: { role: "user", content: "插队消息" },
		},
		{
			type: "message",
			entryId: "e-a2",
			turnId: "turn-b",
			message: { role: "assistant", content: [{ type: "text", text: "回复二" }], stopReason: "end_turn" },
		},
	];
	const store = await mount("", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");
	await act(async () => {
		await manager?.openSession(cwd, sessionPath);
	});
	if (!eventHandler) throw new Error("subscribe handler not captured");
	const emit = (event: unknown): void => {
		act(() => eventHandler?.(event));
	};
	const base = { schemaVersion: 1, sessionId: runtimeId, eventId: "e", timestamp: Date.now(), source: "runtime-core" };
	const flushTimers = async (): Promise<void> => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 150));
		});
	};

	// 旧回合：用户消息 + 部分回复 streaming 中，第二条消息已入队。
	emit({ ...base, type: "conversation.turn.started", turnId: "turn-a" });
	emit({
		...base,
		type: "conversation.message.appended",
		turnId: "turn-a",
		messageId: "e-u1",
		message: { role: "user", content: "第一条", timestamp: base.timestamp },
	});
	emit(assistantTextDelta(base, "turn-a", "部分回复", 1));
	await flushTimers();
	emit({
		...base,
		type: "queue.changed",
		paused: false,
		entries: [{ id: "q-2", behavior: "followUp", displayText: "插队消息" }],
		snapshot: {},
	});

	// 先停止再升级到强制中断，剩余条目暂停，用户可以显式发送其中一条。
	const { activeTurnStopStateAtom, turnStopsAtom } = await import("@shared/store/message-queue-atoms");
	await act(async () => manager?.abortMessage());
	expect(currentRequest.signal.aborted).toBe(false);
	expect(store.get(activeTurnStopStateAtom)).toBe("waiting");
	await act(async () => manager?.abortMessage());
	expect(currentRequest.signal.aborted).toBe(true);
	emit({ ...base, type: "conversation.turn.cancelled", turnId: "turn-a" });
	expect(store.get(turnStopsAtom).has(runtimeId)).toBe(false);
	emit({ ...base, type: "queue.changed", stopRequestedTurnId: "turn-a", paused: true, entries: [], snapshot: {} });
	expect(store.get(turnStopsAtom).has(runtimeId)).toBe(false);
	await act(async () => manager?.sendQueuedNow(runtimeId, "q-2"));
	emit({ ...base, type: "queue.changed", paused: false, entries: [], snapshot: {} });
	expect(store.get(chatMessagesAtom)).toHaveLength(2);
	emit({ ...base, type: "conversation.turn.started", turnId: "turn-b" });
	emit({
		...base,
		type: "conversation.message.appended",
		turnId: "turn-b",
		messageId: "e-u2",
		message: { role: "user", content: "插队消息", timestamp: base.timestamp + 1 },
	});
	const interruptedMessages = store.get(chatMessagesAtom);
	expect(interruptedMessages).toHaveLength(4);
	expect(interruptedMessages[1]).toMatchObject({
		kind: "agent",
		phase: "aborted",
		text: "部分回复",
	});
	expect(interruptedMessages[2]).toMatchObject({ kind: "user", text: "插队消息" });
	expect(interruptedMessages[3]).toMatchObject({ kind: "agent", phase: "streaming", text: "" });
	emit(assistantTextDelta(base, "turn-b", "回复二", 2));
	await flushTimers();
	historyRef.current = canonicalAfterInterrupt;
	emit({ ...base, type: "conversation.turn.completed", turnId: "turn-b", stopReason: "stop" });
	// 等 canonical 重拉落地。
	await flushTimers();

	const shape = store
		.get(chatMessagesAtom)
		.flatMap((message) =>
			message.kind !== "event" && (message.text?.length ?? 0) > 0 ? [[message.role, message.text]] : [],
		);
	// 中途快照与 canonical 落地后都必须保留「部分回复」，且顺序正确。
	expect(shape).toEqual([
		["user", "第一条"],
		["assistant", "部分回复"],
		["user", "插队消息"],
		["assistant", "回复二"],
	]);
});

it("已有会话中切换目标，原文与附件使用同一条用户消息，后续补充不再建目标", async () => {
	const store = await mount("第一条", false);
	const { chatMessagesAtom, inputValueAtom, mentionedFilesAtom } = await import("@shared/store/atoms");
	const startGoal = vi.fn(async () => ({ status: "completed" as const, turnId: "goal-turn" }));
	window.tengen.session.startGoal = startGoal;
	await act(async () => {
		await manager?.sendMessage();
		store.set(inputValueAtom, "继续修复");
		store.set(mentionedFilesAtom, [{ name: "a.ts", path: "/workspace/a.ts", isDirectory: false }]);
		await manager?.sendMessage(undefined, { startGoal: true });
		await manager?.sendMessage("不要修改接口");
	});
	const users = store.get(chatMessagesAtom).filter((message) => message.kind === "user");
	expect(users.map((message) => message.text)).toEqual(["第一条", "继续修复", "不要修改接口"]);
	expect(startGoal.mock.calls).toEqual([
		[
			runtimeId,
			expect.objectContaining({
				text: "继续修复",
				messageId: users[1]?.id,
				attachments: [{ kind: "file", path: "/workspace/a.ts" }],
			}),
		],
	]);
	expect(mocks.prompt.mock.calls.map((call) => call[1])).toMatchObject([{ text: "第一条" }, { text: "不要修改接口" }]);
	expect(store.get(inputValueAtom)).toBe("");
});

it("目标提交未投递时，重试沿用目标意图及同一消息，不覆盖下一条草稿", async () => {
	const store = await mount("修复问题", false);
	const { chatMessagesAtom, inputValueAtom } = await import("@shared/store/atoms");
	const { failedPromptResendAtom } = await import("./failed-prompt-resend");
	const startGoal = vi
		.fn<typeof window.tengen.session.startGoal>()
		.mockRejectedValueOnce(new Error("unavailable"))
		.mockResolvedValueOnce({ status: "completed", turnId: "turn-1" });
	window.tengen.session.startGoal = startGoal;
	await act(async () => {
		await manager?.sendMessage(undefined, { startGoal: true });
	});
	const id = store.get(chatMessagesAtom)[0]?.id;
	expect(store.get(failedPromptResendAtom)).toMatchObject({ promptId: id });
	store.set(inputValueAtom, "下一条");
	await act(async () => store.get(failedPromptResendAtom)?.resend());
	expect(store.get(chatMessagesAtom)).toMatchObject([
		{ id, kind: "user", text: "修复问题", deliveryPhase: "completed" },
	]);
	expect(startGoal.mock.calls.map(([, request]) => request.messageId)).toEqual([id, id]);
	expect(store.get(inputValueAtom)).toBe("下一条");
});

it("目标附件落盘时改写输入，不能清掉后来的草稿或偷发旧目标", async () => {
	const store = await mount("旧目标", false);
	const { attachedImagesAtom, inputValueAtom, chatMessagesAtom } = await import("@shared/store/atoms");
	store.set(attachedImagesAtom, [{ id: "img", data: "aW1n", mimeType: "image/png", name: "test.png" }]);
	const ready = deferred<[]>();
	vi.mocked(window.tengen.dialog.persistImages).mockReturnValueOnce(ready.promise);
	window.tengen.session.startGoal = vi.fn(async () => ({ status: "completed" as const }));
	await act(async () => {
		const pending = manager?.sendMessage(undefined, { startGoal: true });
		store.set(inputValueAtom, "新草稿");
		ready.resolve([]);
		await pending;
	});
	expect(store.get(inputValueAtom)).toBe("新草稿");
	expect(store.get(chatMessagesAtom)).toEqual([]);
});

it("空闲发送：正常上屏乐观气泡并返回 sent", async () => {
	const store = await mount("普通消息", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		result = await manager?.sendMessage();
	});

	expect(result).toEqual({ status: "sent" });
	expect(store.get(chatMessagesAtom).flatMap((message) => (message.kind === "event" ? [] : [message.text]))).toContain(
		"普通消息",
	);
});

it("编辑较早的消息后发送：退回到它之前另开分支再发，不删后续对话", async () => {
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	// 主进程边界按到达顺序记账：先回退历史，再发 prompt。
	const historyLog: string[] = [];
	sessionApi.navigateForEdit = async (_sessionId: string, entryId: string) => {
		historyLog.push(`branch-from:${entryId}`);
		return { text: "原来的问题", cancelled: false };
	};
	sessionApi.replaceLastUserMessage = async (_sessionId: string, entryId: string) => {
		historyLog.push(`delete:${entryId}`);
		return { leafId: null };
	};
	mocks.prompt.mockImplementation(async (...args: unknown[]) => {
		historyLog.push(`prompt:${(args[1] as { text: string }).text}`);
		return { status: "completed" };
	});
	const store = await mount("改过的问题", false);
	const { chatMessagesAtom, pendingMessageEditAtom } = await import("@shared/store/atoms");
	store.set(pendingMessageEditAtom, { entryId: "entry-early", mode: "branch" });

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		result = await manager?.sendMessage();
	});

	expect(result).toEqual({ status: "sent" });
	expect(historyLog).toEqual(["branch-from:entry-early", "prompt:改过的问题"]);
	expect(store.get(pendingMessageEditAtom)).toBeNull();
	expect(store.get(chatMessagesAtom).flatMap((message) => (message.kind === "user" ? [message.text] : []))).toEqual([
		"改过的问题",
	]);
});

it("未投递的图文消息重发：拒绝后仍可重试，复用原气泡和附件，不消费新草稿", async () => {
	const store = await mount("分析附件", false);
	const { attachedImagesAtom, chatMessagesAtom, inputValueAtom, mentionedFilesAtom, knowledgeRetrievalActiveAtom } =
		await import("@shared/store/atoms");
	const { failedPromptResendAtom } = await import("./failed-prompt-resend");
	const image = { id: "image-1", data: "aW1n", mimeType: "image/png", name: "pasted.png" };
	store.set(attachedImagesAtom, [image]);
	store.set(mentionedFilesAtom, [{ path: "/workspace/a.ts", name: "a.ts", isDirectory: false }]);
	store.set(knowledgeRetrievalActiveAtom, true);
	mocks.prompt
		.mockResolvedValueOnce({ status: "failed", error: { message: "模型尚未就绪" } })
		.mockRejectedValueOnce(new Error("IPC 断开"))
		.mockResolvedValueOnce({ status: "completed", turnId: "turn-retried" });
	await act(async () => {
		await manager?.sendMessage();
	});
	const promptId = store.get(chatMessagesAtom)[0]?.id;
	const original = store.get(failedPromptResendAtom);
	expect(original).toMatchObject({ runtimeId, promptId });
	expect(mocks.prompt.mock.calls[0]?.[1]).toMatchObject({
		messageId: promptId,
		text: "分析附件",
		images: [{ data: image.data }],
		attachments: [{ path: "/workspace/a.ts" }],
		metadata: { knowledgeMode: true },
	});
	const nextImage = { ...image, id: "next", data: "bmV4dA==" };
	store.set(inputValueAtom, "下一条草稿");
	store.set(attachedImagesAtom, [nextImage]);
	store.set(knowledgeRetrievalActiveAtom, false);
	await act(async () => original?.resend());
	expect(store.get(chatMessagesAtom)).toMatchObject([
		{ kind: "user", id: promptId, deliveryPhase: "failed" },
		{ kind: "agent", blocks: [{ type: "error", text: "IPC 断开", localFailure: { failedPromptId: promptId } }] },
	]);
	const next = store.get(failedPromptResendAtom);
	expect(next).toMatchObject({ runtimeId, promptId });
	await act(async () => {
		await original?.resend();
		await next?.resend();
	});
	const originalRequest = mocks.prompt.mock.calls[0]?.[1];
	expect(mocks.prompt.mock.calls.map(([, request]) => request)).toEqual([
		originalRequest,
		originalRequest,
		originalRequest,
	]);
	expect(store.get(chatMessagesAtom)).toMatchObject([{ kind: "user", id: promptId, deliveryPhase: "completed" }]);
	expect(store.get(failedPromptResendAtom)).toBeNull();
	expect(store.get(inputValueAtom)).toBe("下一条草稿");
	expect(store.get(attachedImagesAtom)).toEqual([nextImage]);
});

it.each(["切到其他会话", "发送下一条消息"])("未投递的请求在%s后失效，旧回调不投递", async (action) => {
	const store = await mount("最初的问题", false);
	const { activeSessionAtom } = await import("@shared/store/atoms");
	const { failedPromptResendAtom } = await import("./failed-prompt-resend");
	mocks.prompt.mockRejectedValueOnce(new Error("IPC 断开"));
	await act(async () => {
		await manager?.sendMessage();
	});
	const original = store.get(failedPromptResendAtom);
	expect(original?.runtimeId).toBe(runtimeId);
	await act(async () => {
		if (action === "切到其他会话") {
			store.set(activeSessionAtom, { cwd, runtimeId: "another", sessionPath: "/other" });
			store.set(activeSessionAtom, { cwd, runtimeId, sessionPath });
		} else {
			await manager?.sendMessage("新的问题");
		}
		await original?.resend();
	});
	expect(store.get(failedPromptResendAtom)).toBeNull();
	const requested = mocks.prompt.mock.calls.map(([id, request]) => [id, (request as { text: string }).text]);
	expect(requested).toEqual(
		action === "切到其他会话"
			? [[runtimeId, "最初的问题"]]
			: [
					[runtimeId, "最初的问题"],
					[runtimeId, "新的问题"],
				],
	);
});

it("重发被 Runtime 收下后失败时，退出原消息重发并保留模型错误", async () => {
	const store = await mount("继续原任务", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");
	const { failedPromptResendAtom } = await import("./failed-prompt-resend");
	const response = deferred<unknown>();
	mocks.prompt
		.mockRejectedValueOnce(new Error("IPC 断开"))
		.mockReturnValueOnce(response.promise)
		.mockResolvedValue({ status: "failed", turnId: "duplicate", error: { message: "不应多开一轮" } });
	await act(async () => {
		await manager?.sendMessage();
	});
	const entry = store.get(failedPromptResendAtom);
	expect(entry?.runtimeId).toBe(runtimeId);
	const retry = entry?.resend();
	expect(store.get(chatMessagesAtom)).toMatchObject([{ kind: "user", deliveryPhase: "pending" }]);
	expect(store.get(failedPromptResendAtom)).toBeNull();
	await act(async () => {
		await entry?.resend();
		response.resolve({ status: "failed", turnId: "retry-turn", error: { message: "503 unavailable" } });
		await retry;
	});
	expect(store.get(chatMessagesAtom)).toMatchObject([
		{ kind: "user", id: entry?.promptId, deliveryPhase: "completed" },
		{ kind: "agent", blocks: [{ type: "error", turnId: "retry-turn", text: "503 unavailable" }] },
	]);
	expect(store.get(failedPromptResendAtom)).toBeNull();
});

it("失败回执：即使 error 事件未到达也上屏错误并返回 failed", async () => {
	mocks.prompt.mockImplementation(async () => ({
		status: "failed",
		turnId: "turn-failed-1",
		error: { code: "QUOTA_EXCEEDED", message: "供应商额度已用完", retryable: false, origin: "provider" },
	}));
	const store = await mount("额度测试", false);
	const { activeSessionStreamingAtom, chatMessagesAtom } = await import("@shared/store/atoms");

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		result = await manager?.sendMessage();
	});

	expect(result).toEqual({ status: "failed", error: { message: "供应商额度已用完" } });
	expect(store.get(chatMessagesAtom)[0]).toMatchObject({ kind: "user", deliveryPhase: "completed" });
	expect(store.get((await import("./failed-prompt-resend")).failedPromptResendAtom)).toBeNull();
	expect(store.get(activeSessionStreamingAtom)).toBe(false);
	expect(store.get(chatMessagesAtom).at(-1)).toMatchObject({
		role: "assistant",
		blocks: [{ type: "error", turnId: "turn-failed-1", text: "供应商额度已用完" }],
	});
});

it("失败收尾：agent_end 的落后历史快照不会清掉刚显示的错误卡片", async () => {
	let eventHandler: SessionEventHandler | undefined;
	const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
	const autoTitle = vi.fn();
	sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
	sessionApi.autoTitle = autoTitle;
	sessionApi.getSessionPath = vi.fn(async () => sessionPath);
	sessionApi.getState = vi.fn(async () => ({
		activeToolNames: [],
		contextPercent: null,
		contextWindow: 128_000,
		executionMode: "full-access",
		isStreaming: false,
		messageCount: 1,
		model: null,
		scenario: "project",
	}));
	sessionApi.getFullHistory = vi.fn(async () => [
		{ type: "message", entryId: "user-1", message: { role: "user", content: "额度测试" } },
	]);
	sessionApi.subscribe = vi.fn(async (_sessionId: string, handler: SessionEventHandler) => {
		eventHandler = handler;
		return vi.fn();
	});
	const store = await mount("", false);
	const { chatMessagesAtom } = await import("@shared/store/atoms");
	await act(async () => {
		await manager?.openSession(cwd, sessionPath);
		// An idle session maps its whole history when the renderer is idle.
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	if (!eventHandler) throw new Error("subscribe handler not captured");
	const base = {
		schemaVersion: 1,
		sessionId: runtimeId,
		eventId: "event-error",
		timestamp: Date.now(),
		source: "runtime-core",
	};

	act(() => {
		eventHandler?.({
			...base,
			type: "error",
			turnId: "turn-failed-1",
			retryAttempts: 0,
			error: {
				code: "AI_BILLING_REQUIRED",
				message: "供应商额度已用完",
				retryable: false,
				origin: "provider",
			},
		});
	});
	expect(store.get(chatMessagesAtom).at(-1)).toMatchObject({
		kind: "agent",
		blocks: [expect.objectContaining({ type: "error", turnId: "turn-failed-1", text: "供应商额度已用完" })],
	});

	// The terminal fact refreshes history, which has not persisted the failure yet.
	await act(async () => {
		eventHandler?.({
			...base,
			eventId: "event-end",
			type: "conversation.turn.failed",
			turnId: "turn-failed-1",
			error: { code: "AI_BILLING_REQUIRED", message: "供应商额度已用完", retryable: false, origin: "provider" },
		});
		await Promise.resolve();
		await Promise.resolve();
	});
	expect(sessionApi.getFullHistory).toHaveBeenCalledTimes(2);

	expect(store.get(chatMessagesAtom).at(-1)).toMatchObject({
		kind: "agent",
		blocks: [expect.objectContaining({ type: "error", turnId: "turn-failed-1", text: "供应商额度已用完" })],
	});
	expect(autoTitle).not.toHaveBeenCalled();
});

it("运行时创建期间连续暂存的两条截图在首次图片读取延迟时仍按顺序发送", { timeout: 30_000 }, async () => {
	const store = await mount("first", false);
	const {
		activeInputDraftKeyAtom,
		browserCapturesAtom,
		inputValueAtom,
		modelSupportsImagesAtom,
		pendingSessionCreationAtom,
		chatMessagesAtom,
	} = await import("@shared/store/atoms");
	const capture = {
		version: 1 as const,
		id: "first",
		imagePath: "/cache/first.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 20,
		height: 20,
		viewport: { width: 20, height: 20 },
		rect: { x: 0, y: 0, width: 10, height: 10 },
		note: "first note",
	};
	const started = deferred<void>();
	const release = deferred<void>();
	vi.stubGlobal("fetch", async () => {
		started.resolve(undefined);
		await release.promise;
		return { ok: true, blob: async () => new Blob([new Uint8Array([1])]) };
	});
	await act(async () => {
		store.set(activeInputDraftKeyAtom, sessionPath);
		store.set(modelSupportsImagesAtom, true);
		store.set(pendingSessionCreationAtom, { cwd, interactionId: "two-sends" });
		store.set(browserCapturesAtom, [capture]);
		const first = manager?.sendMessage();
		store.set(inputValueAtom, "second");
		store.set(browserCapturesAtom, [
			{ ...capture, id: "second", imagePath: "/cache/second.png", note: "second note" },
		]);
		const second = manager?.sendMessage();
		store.set(pendingSessionCreationAtom, null);
		await started.promise;
		expect(store.get(chatMessagesAtom).map((message) => message.kind)).toEqual(["user", "user"]);
		release.resolve(undefined);
		await Promise.all([first, second]);
	});
	for (const [index, text] of ["first", "second"].entries()) {
		expect(mocks.prompt.mock.calls[index]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					text,
					context: [
						expect.objectContaining({
							metadata: expect.objectContaining({
								captures: [expect.objectContaining({ id: text, note: `${text} note` })],
							}),
						}),
					],
				}),
			]),
		);
	}
});

it.each([
	{ stagedSupport: true, currentSupport: false },
	{ stagedSupport: false, currentSupport: true },
])(
	"暂存发送按暂存时所选模型的图片能力决定是否附带截图（暂存 $stagedSupport，当前 $currentSupport）",
	{ timeout: 30_000 },
	async ({ stagedSupport, currentSupport }) => {
		const store = await mount("检查这个页面", false);
		const { activeInputDraftKeyAtom, browserCapturesAtom, modelSupportsImagesAtom, newSessionInputDraftKey } =
			await import("@shared/store/atoms");
		const { stageNewSessionSend } = await import("../services/staged-new-session-send");
		const capture = {
			version: 1 as const,
			id: "capture-model",
			imagePath: "/cache/capture-model.png",
			url: "https://example.test/",
			title: "Example",
			mode: "region" as const,
			width: 20,
			height: 20,
			viewport: { width: 20, height: 20 },
			rect: { x: 0, y: 0, width: 10, height: 10 },
			note: "note",
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array([1])]) })),
		);
		store.set(activeInputDraftKeyAtom, newSessionInputDraftKey(cwd));
		store.set(browserCapturesAtom, [capture]);
		store.set(modelSupportsImagesAtom, stagedSupport);
		const stagedInput = stageNewSessionSend(undefined, "model-switch");
		if (!stagedInput) throw new Error("New-session send should have been staged");
		// 运行时创建期间用户切到另一个模型，选择器把图片能力同步成新模型的值。
		store.set(modelSupportsImagesAtom, currentSupport);

		await act(async () => {
			await manager?.sendMessage(undefined, { stagedInput, stagedInputOrigin: "new-session" });
		});

		const [, request] = mocks.prompt.mock.calls[0] as unknown as [string, { images?: unknown[] }];
		expect(request.images ?? []).toHaveLength(stagedSupport ? 1 : 0);
	},
);

it.each(["rejected", "failed"] as const)(
	"排队中的截图消息发送失败（%s）后，正文、截图和备注回到输入框",
	async (failure) => {
		if (failure === "rejected") {
			mocks.prompt.mockImplementation(async () => {
				throw new Error("IPC 断开");
			});
		} else {
			mocks.prompt.mockImplementation(async () => ({ status: "failed", error: { message: "队列已满" } }));
		}
		const store = await mount("排队消息", true);
		const {
			activeInputDraftKeyAtom,
			browserCapturesAtom,
			conversationFeedAtom,
			inputValueAtom,
			modelSupportsImagesAtom,
		} = await import("@shared/store/atoms");
		const capture = {
			version: 1 as const,
			id: "capture-queued",
			imagePath: "/cache/capture-queued.png",
			url: "https://example.test/",
			title: "Example",
			mode: "region" as const,
			width: 20,
			height: 20,
			viewport: { width: 20, height: 20 },
			rect: { x: 0, y: 0, width: 10, height: 10 },
			note: "看右上角",
		};
		store.set(activeInputDraftKeyAtom, sessionPath);
		store.set(modelSupportsImagesAtom, false);
		store.set(browserCapturesAtom, [capture]);

		let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
		await act(async () => {
			result = await manager?.sendMessage();
		});

		expect(result?.status).toBe("failed");
		expect(store.get(conversationFeedAtom).queuedUsers).toEqual([]);
		expect(store.get((await import("./failed-prompt-resend")).failedPromptResendAtom)).toBeNull();
		expect(store.get(inputValueAtom)).toBe("排队消息");
		expect(store.get(browserCapturesAtom)).toEqual([capture]);
	},
);

it("排队消息失败时用户已在写下一条，新草稿保留、失败的消息进入可找回列表", async () => {
	const promptStarted = deferred<void>();
	const promptResult = deferred<unknown>();
	mocks.prompt.mockImplementation(async () => {
		promptStarted.resolve(undefined);
		return promptResult.promise;
	});
	const store = await mount("排队消息", true);
	const { activeInputDraftKeyAtom, browserCapturesAtom, inputSegmentsAtom, inputValueAtom, modelSupportsImagesAtom } =
		await import("@shared/store/atoms");
	const capture = {
		version: 1 as const,
		id: "capture-queued-newer",
		imagePath: "/cache/capture-queued-newer.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 20,
		height: 20,
		viewport: { width: 20, height: 20 },
		rect: { x: 0, y: 0, width: 10, height: 10 },
		note: "看右上角",
	};
	store.set(activeInputDraftKeyAtom, sessionPath);
	store.set(modelSupportsImagesAtom, false);
	store.set(browserCapturesAtom, [capture]);

	const send = manager?.sendMessage();
	await promptStarted.promise;
	store.set(inputValueAtom, "下一条");
	store.set(inputSegmentsAtom, [{ kind: "text", text: "下一条" }]);
	promptResult.resolve({ status: "failed", error: { message: "队列已满" } });
	await act(async () => {
		await send;
	});

	expect(store.get(inputValueAtom)).toBe("下一条");
	expect(store.get(browserCapturesAtom)).toEqual([]);
});

it("排队消息已开始一轮、这一轮失败时，不把消息还原回输入框，免得重发成两条", async () => {
	// 带 turnId 的失败回执：这一轮已经收下这条消息，它留在历史里，失败只体现为错误块。
	mocks.prompt.mockImplementation(async () => ({
		status: "failed",
		turnId: "turn-1",
		error: { message: "模型调用失败" },
	}));
	const store = await mount("排队消息", true);
	const {
		activeInputDraftKeyAtom,
		browserCapturesAtom,
		conversationFeedAtom,
		inputValueAtom,
		modelSupportsImagesAtom,
	} = await import("@shared/store/atoms");
	const capture = {
		version: 1 as const,
		id: "capture-turn-failed",
		imagePath: "/cache/capture-turn-failed.png",
		url: "https://example.test/",
		title: "Example",
		mode: "region" as const,
		width: 20,
		height: 20,
		viewport: { width: 20, height: 20 },
		rect: { x: 0, y: 0, width: 10, height: 10 },
		note: "看右上角",
	};
	store.set(activeInputDraftKeyAtom, sessionPath);
	store.set(modelSupportsImagesAtom, false);
	store.set(browserCapturesAtom, [capture]);

	let result: Awaited<ReturnType<SessionManagerProbe["sendMessage"]>>;
	await act(async () => {
		result = await manager?.sendMessage();
	});

	expect(result?.status).toBe("failed");
	expect(store.get(inputValueAtom)).toBe("");
	expect(store.get(browserCapturesAtom)).toEqual([]);
	expect(JSON.stringify(store.get(conversationFeedAtom))).toContain("模型调用失败");
});

it(
	"点击停止取消未落盘首条消息后自动还原输入框，切模型重发时输出正确落在第二条消息下方",
	{ timeout: 30_000 },
	async () => {
		const sessionApi = (window as unknown as { tengen: { session: Record<string, unknown> } }).tengen.session;
		let emitEvent: SessionEventHandler | undefined;
		const historyEntries: unknown[] = [];
		const firstPromptStarted = deferred<void>();
		const firstPromptOutcome = deferred<unknown>();
		let promptCall = 0;

		sessionApi.create = vi.fn(async () => ({ cwd, sessionId: runtimeId, sessionPath }));
		sessionApi.getSessionPath = vi.fn(async () => sessionPath);
		sessionApi.getFullHistory = vi.fn(async () => historyEntries.slice());
		sessionApi.getState = vi.fn(async () => ({
			activeToolNames: [],
			contextPercent: null,
			contextWindow: 128_000,
			executionMode: "sandbox",
			isStreaming: false,
			messageCount: 0,
			model: null,
			scenario: "project",
		}));
		sessionApi.updateSettings = vi.fn(async () => undefined);
		sessionApi.attach = vi.fn(
			async (
				_sessionId: string,
				handlers: { onSnapshot: (snapshot: unknown) => void; onEvent: SessionEventHandler },
			) => {
				emitEvent = handlers.onEvent;
				handlers.onSnapshot({ history: [] });
				return vi.fn();
			},
		);
		sessionApi.abort = vi.fn(async () => {
			firstPromptOutcome.resolve({ status: "cancelled" });
		});
		mocks.prompt.mockImplementation(async (_sessionId: unknown, rawRequest: unknown) => {
			const request = rawRequest as { text: string; messageId: string };
			promptCall += 1;
			if (promptCall === 1) {
				firstPromptStarted.resolve(undefined);
				return firstPromptOutcome.promise;
			}
			const base = { schemaVersion: 1, sessionId: runtimeId, timestamp: 2_000 };
			emitEvent?.({
				...base,
				eventId: "e-start",
				sequence: 1,
				channel: "runtime",
				source: "runtime-core",
				type: "conversation.turn.started",
				turnId: "turn-2",
			});
			emitEvent?.({
				...base,
				eventId: "e-user",
				sequence: 2,
				channel: "runtime",
				source: "runtime-core",
				type: "conversation.message.appended",
				turnId: "turn-2",
				messageId: request.messageId,
				message: { role: "user", content: [{ type: "text", text: request.text }], timestamp: 2_000 },
			});
			emitEvent?.(assistantTextDelta(base, "turn-2", "修复方案如下", 3));
			historyEntries.push(
				{
					type: "message",
					entryId: "entry-u2",
					messageId: request.messageId,
					turnId: "turn-2",
					message: { role: "user", content: [{ type: "text", text: request.text }], timestamp: 2_000 },
				},
				{
					type: "message",
					entryId: "entry-a2",
					turnId: "turn-2",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "修复方案如下" }],
						stopReason: "stop",
						provider: "load",
						model: "sol",
						timestamp: 2_500,
					},
				},
			);
			emitEvent?.({
				...base,
				eventId: "e-end",
				sequence: 4,
				channel: "runtime",
				source: "runtime-core",
				type: "conversation.turn.completed",
				turnId: "turn-2",
				stopReason: "stop",
			});
			return { status: "completed", turnId: "turn-2" };
		});

		const store = await mount("请分析兑换码输入失效问题", false);
		const {
			activeInputDraftKeyAtom,
			activeSessionStreamingAtom,
			chatMessagesAtom,
			inputValueAtom,
			newSessionInputDraftKey,
			pendingSessionSendAtom,
			selectedModelAtom,
		} = await import("@shared/store/atoms");
		const { stageNewSessionSend } = await import("../services/staged-new-session-send");
		const { collectModelSwitchLabels } = await import("../components/message-list/message-list-derived");

		let stagedInput: ReturnType<typeof stageNewSessionSend> = null;
		await act(async () => {
			store.set(activeInputDraftKeyAtom, newSessionInputDraftKey(cwd));
			store.set(selectedModelAtom, "cc/opus");
			stagedInput = stageNewSessionSend(undefined, "new-session-cancel-repro");
			if (!stagedInput) throw new Error("Expected staged new-session send");
			store.set(pendingSessionSendAtom, {
				messageId: stagedInput.optimisticMessage.id,
				interactionId: "new-session-cancel-repro",
			});
		});
		if (!stagedInput) throw new Error("Expected staged new-session send");

		let firstSendPromise: Promise<unknown> | undefined;
		await act(async () => {
			await manager?.openSession(cwd, undefined, "sandbox", {
				preserveMessagesBeforeCreate: true,
				onPromptReady: () => {
					firstSendPromise = manager?.sendMessage(undefined, {
						stagedInput: stagedInput ?? undefined,
						stagedInputOrigin: "new-session",
					});
				},
			});
		});
		await firstPromptStarted.promise;

		// 用户点击停止：第一条消息尚未落盘即被取消
		await act(async () => {
			await manager?.abortMessage();
			await firstSendPromise;
		});

		expect(store.get(activeSessionStreamingAtom)).toBe(false);
		expect(store.get(chatMessagesAtom)).toEqual([]);
		expect(store.get(inputValueAtom)).toBe("请分析兑换码输入失效问题");

		// 切换模型并再次发送
		await act(async () => {
			store.set(selectedModelAtom, "load/sol");
		});
		await act(async () => {
			await manager?.sendMessage();
		});
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					store.get(chatMessagesAtom).some((item) => item.kind === "agent" && item.entryId === "entry-a2"),
				).toBe(true),
			);
		});

		const messages = store.get(chatMessagesAtom);
		expect(messages.map((item) => item.kind)).toEqual(["user", "agent"]);
		expect(messages[0]).toMatchObject({
			kind: "user",
			text: "请分析兑换码输入失效问题",
			model: { provider: "load", id: "sol" },
		});
		expect(messages[1]).toMatchObject({ kind: "agent", phase: "completed", text: "修复方案如下" });
		expect(collectModelSwitchLabels(messages, new Map()).size).toBe(0);
	},
);

it("点击停止取消未落盘消息时，若用户已经开始输入新草稿则不覆盖新内容", async () => {
	const promptStarted = deferred<void>();
	const promptOutcome = deferred<unknown>();
	mocks.prompt.mockImplementation(async () => {
		promptStarted.resolve(undefined);
		return promptOutcome.promise;
	});
	const store = await mount("旧问题", false);
	const { activeInputDraftKeyAtom, chatMessagesAtom, inputSegmentsAtom, inputValueAtom } = await import(
		"@shared/store/atoms"
	);
	store.set(activeInputDraftKeyAtom, sessionPath);

	const sendPromise = manager?.sendMessage();
	await promptStarted.promise;
	store.set(inputValueAtom, "新的问题");
	store.set(inputSegmentsAtom, [{ kind: "text", text: "新的问题" }]);
	promptOutcome.resolve({ status: "cancelled" });
	await act(async () => {
		await sendPromise;
	});

	expect(store.get(chatMessagesAtom)).toEqual([]);
	expect(store.get(inputValueAtom)).toBe("新的问题");
});

it("在前置准备阶段（尚未调用 session.prompt）点击停止时直接中止发送并还原输入框", async () => {
	const persistStarted = deferred<void>();
	const releasePersist = deferred<unknown[]>();
	const dispatchedPrompts: unknown[] = [];
	mocks.prompt.mockImplementation(async (_sessionId: unknown, request: unknown) => {
		dispatchedPrompts.push(request);
		return { status: "completed" };
	});
	vi.mocked(window.tengen.dialog.persistImages).mockImplementation(async () => {
		persistStarted.resolve(undefined);
		return (await releasePersist.promise) as never;
	});
	const store = await mount("带图提问", false);
	const {
		activeInputDraftKeyAtom,
		activeSessionStreamingAtom,
		attachedImagesAtom,
		chatMessagesAtom,
		inputValueAtom,
		pendingSessionSendAtom,
	} = await import("@shared/store/atoms");
	const { stageNewSessionSend } = await import("../services/staged-new-session-send");
	const image = { id: "img-1", data: "aW1n", mimeType: "image/png", name: "shot.png" };
	let stagedInput: ReturnType<typeof stageNewSessionSend> = null;
	await act(async () => {
		store.set(activeInputDraftKeyAtom, sessionPath);
		store.set(attachedImagesAtom, [image]);
		stagedInput = stageNewSessionSend(undefined, "abort-during-persist");
		if (!stagedInput) throw new Error("Expected staged input");
		store.set(pendingSessionSendAtom, {
			messageId: stagedInput.optimisticMessage.id,
			interactionId: "abort-during-persist",
		});
	});
	if (!stagedInput) throw new Error("Expected staged input");

	const sendPromise = manager?.sendMessage(undefined, { stagedInput, stagedInputOrigin: "new-session" });
	await persistStarted.promise;

	await act(async () => {
		await manager?.abortMessage();
	});
	// 点击停止后立刻撤下气泡并还原输入框，不必等耗时的前置准备结束
	expect(store.get(pendingSessionSendAtom)).toBeNull();
	expect(store.get(activeSessionStreamingAtom)).toBe(false);
	expect(store.get(chatMessagesAtom)).toEqual([]);
	expect(store.get(inputValueAtom)).toBe("带图提问");
	expect(store.get(attachedImagesAtom)).toEqual([image]);

	releasePersist.resolve([{ id: "img-1", path: "/cache/shot.png", mimeType: "image/png" }]);
	await act(async () => {
		await sendPromise;
	});
	expect(dispatchedPrompts).toEqual([]);
});
