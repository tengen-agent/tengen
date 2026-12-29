// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { createConversationUserMessage } from "@shared/conversation";
import type { OpenSessionOptions, SessionExecutionMode, StagedSendInput } from "@shared/store/atoms";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useNewSessionSend } from "./useNewSessionSend";

const perf = vi.hoisted(() => ({
	begin: vi.fn(() => "00000000-0000-4000-8000-000000000001"),
	mark: vi.fn(),
}));

const stagedSend = vi.hoisted(() => ({
	abortHandlers: new Map<string, () => void>(),
	restore: vi.fn(),
	restorePending: vi.fn(),
	stage: vi.fn<(overrideText?: string, interactionId?: string) => StagedSendInput | null>(() => ({
		draftKey: "new:C:/workspace",
		rawText: "hello",
		inputSegments: [{ kind: "text", text: "hello" }],
		hasOverride: false,
		attachedImages: [],
		mentionedFiles: [],
		appshot: null,
		selectedModel: null,
		optimisticMessage: createConversationUserMessage({ id: "user-staged", text: "hello" }),
	})),
}));

vi.mock("@shared/lib/perf-send", () => ({
	perfSendBegin: perf.begin,
	perfSendMark: perf.mark,
}));

vi.mock("../../services/staged-new-session-send", () => ({
	registerPendingSendAbort: (id: string, onAbort: () => void) => {
		stagedSend.abortHandlers.set(id, onAbort);
		return () => {
			if (stagedSend.abortHandlers.get(id) === onAbort) stagedSend.abortHandlers.delete(id);
		};
	},
	restoreStagedNewSessionSend: stagedSend.restore,
	restoreStagedPendingSessionSend: stagedSend.restorePending,
	stageNewSessionSend: stagedSend.stage,
}));

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolvePromise: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: (value) => resolvePromise?.(value) };
}

describe("useNewSessionSend", () => {
	it("leaves Agent configuration to the host when creating a conversation", async () => {
		const openSession = vi.fn(
			async (_cwd: string, _path?: string, _mode?: SessionExecutionMode, _options?: OpenSessionOptions) => {},
		);
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				openSession,
				sendMessage: async () => undefined,
			}),
		);
		await act(async () => {
			await result.current.send();
		});
		expect(openSession).toHaveBeenCalledOnce();
		expect(openSession.mock.calls[0]?.[3]).not.toHaveProperty("agentConfiguration");
	});

	it("passes only the selected Agent's identity, never its capabilities", async () => {
		const openSession = vi.fn(
			async (_cwd: string, _path?: string, _mode?: SessionExecutionMode, _options?: OpenSessionOptions) => {},
		);
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				openSession,
				sendMessage: async () => undefined,
				agentProfileId: "agent-1",
			}),
		);
		await act(async () => {
			await result.current.send();
		});
		const options = openSession.mock.calls[0]?.[3];
		expect(options).toMatchObject({ agentProfileId: "agent-1" });
		// 白名单裁剪权必须留在主进程：渲染层一旦能自述能力，白名单就从约束退化成建议。
		expect(options).not.toHaveProperty("agentConfiguration");
		expect(options).not.toHaveProperty("skills");
		expect(options).not.toHaveProperty("mcpServers");
	});
	beforeEach(() => {
		vi.clearAllMocks();
		stagedSend.abortHandlers.clear();
		stagedSend.stage.mockReturnValue({
			draftKey: "new:C:/workspace",
			rawText: "hello",
			inputSegments: [{ kind: "text", text: "hello" }],
			hasOverride: false,
			attachedImages: [],
			mentionedFiles: [],
			appshot: null,
			selectedModel: null,
			optimisticMessage: createConversationUserMessage({ id: "user-staged", text: "hello" }),
		});
	});

	it("dispatches at prompt-ready before hydration finishes and suppresses duplicate submits", async () => {
		const opened = deferred<void>();
		const openSession = vi.fn(
			(_cwd: string, _path?: string, _mode?: SessionExecutionMode, options?: OpenSessionOptions) => {
				options?.onPromptReady?.("runtime-1");
				return opened.promise;
			},
		);
		const sendMessage = vi.fn(async () => ({ status: "sent" as const }));
		const { result } = renderHook(() =>
			useNewSessionSend({ cwd: "C:/workspace", executionMode: "sandbox", openSession, sendMessage }),
		);

		let firstSend: Promise<void> | undefined;
		act(() => {
			firstSend = result.current.send();
			void result.current.send();
		});

		expect(openSession).toHaveBeenCalledOnce();
		expect(openSession).toHaveBeenCalledWith(
			"C:/workspace",
			undefined,
			"sandbox",
			expect.objectContaining({
				interactionId: "00000000-0000-4000-8000-000000000001",
				navigateBeforeCreate: true,
				preserveMessagesBeforeCreate: true,
			}),
		);
		expect(sendMessage).toHaveBeenCalledWith(undefined, {
			interactionId: "00000000-0000-4000-8000-000000000001",
			stagedInput: expect.objectContaining({ optimisticMessage: expect.objectContaining({ id: "user-staged" }) }),
			stagedInputOrigin: "new-session",
		});

		await act(async () => {
			opened.resolve(undefined);
			await firstSend;
		});
	});

	it("aborts a pending new-session send while session creation is in flight and restores the draft without dispatching", async () => {
		const { pendingSessionSendAtom } = await import("@shared/store/atoms");
		const { getDefaultStore } = await import("jotai");
		const opened = deferred<void>();
		let triggerPromptReady: (() => void) | undefined;
		const dispatched: unknown[] = [];
		const restoredPending: StagedSendInput[] = [];
		const restoredNewSession: StagedSendInput[] = [];
		stagedSend.restorePending.mockImplementation((input: StagedSendInput) => {
			restoredPending.push(input);
		});
		stagedSend.restore.mockImplementation((input: StagedSendInput) => {
			restoredNewSession.push(input);
		});
		const openSession = vi.fn(
			(_cwd: string, _path?: string, _mode?: SessionExecutionMode, options?: OpenSessionOptions) => {
				triggerPromptReady = () => {
					void options?.onPromptReady?.("runtime-1");
				};
				return opened.promise;
			},
		);
		const sendMessage = async (text?: string, options?: unknown) => {
			dispatched.push({ text, options });
			return { status: "sent" as const };
		};
		const { result } = renderHook(() =>
			useNewSessionSend({ cwd: "C:/workspace", executionMode: "sandbox", openSession, sendMessage }),
		);

		let pendingSend: Promise<void> | undefined;
		act(() => {
			pendingSend = result.current.send();
		});
		expect(getDefaultStore().get(pendingSessionSendAtom)).not.toBeNull();
		expect(stagedSend.abortHandlers.size).toBe(1);

		act(() => {
			for (const cancel of stagedSend.abortHandlers.values()) cancel();
		});
		expect(getDefaultStore().get(pendingSessionSendAtom)).toBeNull();
		expect(restoredPending.map((item) => item.rawText)).toEqual(["hello"]);

		await act(async () => {
			triggerPromptReady?.();
			opened.resolve(undefined);
			await pendingSend;
		});
		expect(dispatched).toEqual([]);
		expect(restoredNewSession).toEqual([]);
	});

	it("does not dispatch and releases the duplicate guard after a create failure", async () => {
		const openSession = vi.fn(
			async (_cwd: string, _path?: string, _mode?: SessionExecutionMode, options?: OpenSessionOptions) => {
				const error = new Error("create failed");
				options?.onCreateError?.(error);
				throw error;
			},
		);
		const sendMessage = vi.fn();
		const { result } = renderHook(() =>
			useNewSessionSend({ cwd: "C:/workspace", executionMode: "full-access", openSession, sendMessage }),
		);

		await act(async () => {
			await expect(result.current.send()).rejects.toThrow("create failed");
		});

		expect(sendMessage).not.toHaveBeenCalled();
		expect(stagedSend.restore).toHaveBeenCalledTimes(1);
		await expect(result.current.send()).rejects.toThrow("create failed");
		expect(openSession).toHaveBeenCalledTimes(2);
	});
	it("先跑完准备步骤再开会话：待创建项目落盘后用真实 cwd 发送", async () => {
		const prepareCwd = vi.fn(async () => "/w/created");
		const openSession = vi.fn(
			(_cwd: string, _path?: string, _mode?: SessionExecutionMode, options?: OpenSessionOptions) => {
				options?.onPromptReady?.("runtime-1");
				return Promise.resolve();
			},
		);
		const sendMessage = vi.fn(async () => ({ status: "sent" as const }));
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				prepareCwd,
				openSession,
				sendMessage,
			}),
		);

		await act(async () => {
			await result.current.send("你好");
		});

		expect(prepareCwd).toHaveBeenCalledOnce();
		expect(openSession).toHaveBeenCalledWith("/w/created", undefined, "sandbox", expect.anything());
		expect(sendMessage).toHaveBeenCalledWith(
			undefined,
			expect.objectContaining({ stagedInput: expect.anything() }),
		);
	});

	it("准备步骤放弃（返回 null）时既不开会话也不发消息，且闸门已释放", async () => {
		const prepareCwd = vi.fn(async () => null);
		const openSession = vi.fn(async () => {});
		const sendMessage = vi.fn(async () => ({ status: "sent" as const }));
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				prepareCwd,
				openSession,
				sendMessage,
			}),
		);

		await act(async () => {
			await result.current.send("你好");
		});

		expect(openSession).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();

		// 闸门释放后仍可重试（用户改个名字再发一次）。
		await act(async () => {
			await result.current.send("你好");
		});
		expect(prepareCwd).toHaveBeenCalledTimes(2);
	});

	it("does not create a runtime when staging finds no sendable input", async () => {
		stagedSend.stage.mockReturnValueOnce(null);
		const openSession = vi.fn(async () => {});
		const sendMessage = vi.fn(async () => ({ status: "sent" as const }));
		const { result } = renderHook(() =>
			useNewSessionSend({ cwd: "C:/workspace", executionMode: "sandbox", openSession, sendMessage }),
		);

		await act(async () => {
			await result.current.send();
		});

		expect(openSession).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("准备期间连点第二次发送不会重复触发准备步骤，避免创建出两个项目", async () => {
		const prepared = deferred<string | null>();
		const prepareCwd = vi.fn(() => prepared.promise);
		const openSession = vi.fn(
			(_cwd: string, _path?: string, _mode?: SessionExecutionMode, options?: OpenSessionOptions) => {
				options?.onPromptReady?.("runtime-1");
				return Promise.resolve();
			},
		);
		const sendMessage = vi.fn(async () => ({ status: "sent" as const }));
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				prepareCwd,
				openSession,
				sendMessage,
			}),
		);

		let firstSend: Promise<void> | undefined;
		act(() => {
			firstSend = result.current.send();
			void result.current.send();
		});

		expect(prepareCwd).toHaveBeenCalledOnce();

		await act(async () => {
			prepared.resolve("/w/created");
			await firstSend;
		});
		expect(openSession).toHaveBeenCalledOnce();
	});

	it("项目准备时目标正文被修改，不将未经用户提交的新内容设为目标", async () => {
		const { inputValueAtom } = await import("@shared/store/atoms");
		const { getDefaultStore } = await import("jotai");
		const store = getDefaultStore();
		const prepared = deferred<string>();
		store.set(inputValueAtom, "first");
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				prepareCwd: () => prepared.promise,
				openSession: async () => { throw new Error("Unexpected session creation for an edited draft"); },
				sendMessage: vi.fn(),
			}),
		);
		await act(async () => {
			const pending = result.current.send(undefined, { startGoal: true });
			store.set(inputValueAtom, "new draft");
			prepared.resolve("C:/workspace");
			await pending;
		});
		expect(store.get(inputValueAtom)).toBe("new draft");
		store.set(inputValueAtom, "");
	});

	it("目标首发也先展示原始消息，订阅就绪后只提交同一份快照", async () => {
		const sendMessage = vi.fn(async () => ({ status: "sent" }));
		const { pendingSessionSendAtom } = await import("@shared/store/atoms");
		const { getDefaultStore } = await import("jotai");
		let ready: OpenSessionOptions["onPromptReady"];
		const opened = deferred<void>();
		const { result } = renderHook(() =>
			useNewSessionSend({
				cwd: "C:/workspace",
				executionMode: "sandbox",
				sendMessage,
				openSession: (_cwd, _path, _mode, options) => {
					ready = options?.onPromptReady;
					return opened.promise;
				},
			}),
		);
		let sent: Promise<void> | undefined;
		act(() => {
			sent = result.current.send(undefined, { startGoal: true });
			void result.current.send(undefined, { startGoal: true });
		});
		expect(getDefaultStore().get(pendingSessionSendAtom)?.messageId).toBe("user-staged");
		expect(sendMessage).not.toHaveBeenCalled();
		await act(async () => {
			await ready?.("runtime-goal");
			opened.resolve(undefined);
			await sent;
		});
		expect(getDefaultStore().get(pendingSessionSendAtom)).toBeNull();
		expect(sendMessage.mock.calls).toEqual([
			[undefined, expect.objectContaining({
				startGoal: true,
				stagedInputOrigin: "new-session",
				stagedInput: expect.objectContaining({
					rawText: "hello",
					optimisticMessage: expect.objectContaining({ id: "user-staged" }),
				}),
			})],
		]);
	});
});
