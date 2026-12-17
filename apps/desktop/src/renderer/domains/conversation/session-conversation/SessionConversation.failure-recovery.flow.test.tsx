// @vitest-environment jsdom
import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import {
	activeSessionAtom,
	activeSessionStreamingAtom,
	batchProjectsAtom,
	type ChatConversationItem,
	type ContentBlock,
	confirmDialogAtom,
	runningSessionPathsAtom,
} from "@shared/store/atoms";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTurnReviewHydrationForTest } from "../../turn-review/hooks/useSessionTurnReviewState";
import { reportUndeliveredPrompt } from "../hooks/failed-prompt-resend";
import {
	bindConversationFeed,
	dispatchConversationFeed,
	resetConversationFeed,
} from "../services/conversation-feed-store";
import { SessionConversation } from "./SessionConversation";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
		i18n: { language: "zh" },
	}),
}));
vi.mock("../hooks/useSkillTokenMeta", () => ({ useSkillTokenMeta: () => () => undefined }));
vi.mock("react-virtuoso", () => ({
	Virtuoso: ({
		data,
		firstItemIndex = 0,
		itemContent,
		computeItemKey,
	}: {
		data: readonly ChatConversationItem[];
		firstItemIndex?: number;
		itemContent: (index: number, item: ChatConversationItem) => ReactNode;
		computeItemKey: (index: number, item: ChatConversationItem) => string;
	}) => (
		<div>
			{data.map((item, position) => {
				const index = firstItemIndex + position;
				return <div key={computeItemKey(index, item)}>{itemContent(index, item)}</div>;
			})}
		</div>
	),
}));

const RUNTIME_ID = "runtime-1";
const SESSION_PATH = "/history/session-1.jsonl";
const RESUME = "messageList.errorBlock.resume";
const FAILED_MARK = "messageList.deliveryFailed.label";

let store = createStore();
let session: { resumeAfterFailure: ReturnType<typeof vi.fn> };
let batchTasks: { resumeTaskAfterFailure: ReturnType<typeof vi.fn> };

const failure: ContentBlock = { type: "error", id: "a1:error:1", text: "503 service unavailable", kind: "server" };
let shown: ChatConversationItem[] = [];

function load(items: ChatConversationItem[], revision: number): void {
	shown = items;
	dispatchConversationFeed({ type: "history.loaded", runtimeId: RUNTIME_ID, revision, items }, store);
}

function showConversation(blocks: ContentBlock[], phase: "failed" | "aborted" = "failed"): void {
	load(
		[
			createConversationUserMessage({ id: "u1", entryId: "u1", text: "Refactor the parser" }),
			createConversationAgentMessage({ id: "a1", entryId: "a1", turnId: "turn-1", blocks, phase }),
		],
		1,
	);
	render(
		<Provider store={store}>
			<SessionConversation
				sessionId={SESSION_PATH}
				workspace={{ id: "/repo", cwd: "/repo", runtimeIds: [RUNTIME_ID] }}
			/>
		</Provider>,
	);
}

function reportNetworkError() {
	dispatchConversationFeed({
		type: "runtime.events",
		runtimeId: RUNTIME_ID,
		events: [{
			schemaVersion: 1,
			sessionId: RUNTIME_ID,
			eventId: "network-error",
			timestamp: 3,
			channel: "runtime",
			source: "runtime-core",
			type: "error",
			retryAttempts: 3,
			error: { code: "AI_TRANSPORT_FAILED", message: "fetch failed", origin: "provider", retryable: false },
		}],
	}, store);
}

function deferResume() {
	let finish!: () => void;
	let fail!: (reason: Error) => void;
	session.resumeAfterFailure.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
		finish = resolve;
		fail = reject;
	}));
	return { finish, fail };
}

/** Stands in for the Runtime: the resumed Turn appends a new reply to the session. */
function replyWith(text: string): () => Promise<void> {
	return async () => {
		load(
			[
				...shown,
				createConversationAgentMessage({
					id: "a2",
					entryId: "a2",
					turnId: "turn-2",
					blocks: [{ type: "text", id: "a2:text:0", text }],
				}),
			],
			2,
		);
	};
}

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class ResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	store = createStore();
	bindConversationFeed(RUNTIME_ID, store);
	resetTurnReviewHydrationForTest();
	store.set(activeSessionAtom, { runtimeId: RUNTIME_ID, sessionPath: SESSION_PATH, cwd: "/repo" });
	session = { resumeAfterFailure: vi.fn(replyWith("Session resumed")) };
	batchTasks = { resumeTaskAfterFailure: vi.fn(replyWith("Batch task resumed")) };
	(window as unknown as { tengen: unknown }).tengen = {
		session,
		batchTasks,
		messageAnnotations: { list: vi.fn().mockResolvedValue([]), onChanged: () => () => {} },
		models: { get: vi.fn().mockResolvedValue([]), fetchRemote: vi.fn().mockResolvedValue([]) },
		turnChanges: {
			getSessionState: vi.fn().mockResolvedValue({ turns: {} }),
			getFileDiff: vi.fn(),
			applyFiles: vi.fn(),
			saveFeedback: vi.fn(),
			onStateUpdated: () => () => {},
		},
	};
});

afterEach(() => {
	cleanup();
	resetConversationFeed(store);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("continuing a conversation after its request failed", () => {
	it("首个响应前 503：从错误卡直接恢复，不追加用户消息，成功后旧卡不再可用", async () => {
		showConversation([failure]);
		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		expect(store.get(confirmDialogAtom)).toBeNull();
		expect(screen.getByText("Session resumed")).toBeTruthy();
		expect(screen.getAllByText("Refactor the parser")).toHaveLength(1);
		expect((screen.getByRole("button", { name: RESUME }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("marks the prompt as failed when the request failed before any reply, and sends it again after confirming", async () => {
		showConversation([failure]);

		expect(screen.getByRole("button", { name: RESUME })).toBeTruthy();
		await act(async () => screen.getByRole("button", { name: FAILED_MARK }).click());

		// Nothing is sent until the user confirms.
		const dialog = store.get(confirmDialogAtom);
		expect(dialog).not.toBeNull();
		expect(screen.queryByText("Session resumed")).toBeNull();

		await act(async () => dialog?.onConfirm(false));
		expect(screen.getByText("Session resumed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: FAILED_MARK })).toBeNull();
		// The prompt is not duplicated by sending it again.
		expect(screen.getAllByText("Refactor the parser")).toHaveLength(1);
	});

	it("网络断开后快速双击和确认旧气泡弹窗只发起一次恢复", async () => {
		const { finish } = deferResume();
		showConversation([{ ...failure, kind: "network", text: "fetch failed" }]);
		await act(async () => screen.getByRole("button", { name: FAILED_MARK }).click());
		const dialog = store.get(confirmDialogAtom);
		const card = screen.getByRole("button", { name: RESUME });
		act(() => {
			card.click();
			card.click();
			dialog?.onConfirm(false);
		});
		for (const name of ["messageList.errorBlock.resuming", "messageList.deliveryFailed.resending"]) {
			expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
		}
		// 只有首次恢复被挂起；重复投递会直接产生第二条回复。
		expect(screen.queryByText("Session resumed")).toBeNull();
		await act(async () => finish());
	});

	it("确认弹窗等待期间切换会话，不向原会话或新会话发送请求", async () => {
		showConversation([failure]);
		await act(async () => screen.getByRole("button", { name: FAILED_MARK }).click());
		const dialog = store.get(confirmDialogAtom);
		expect(dialog).not.toBeNull();
		act(() => store.set(activeSessionAtom, { runtimeId: "other", sessionPath: "/other", cwd: "/repo" }));
		await act(async () => dialog?.onConfirm(false));
		expect(screen.queryByRole("button", { name: RESUME })).toBeNull();
		expect(screen.queryByText("Session resumed")).toBeNull();
	});

	it("offers resume on the error card when the reply did work before failing", async () => {
		const { finish } = deferResume();
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		expect(screen.queryByRole("button", { name: FAILED_MARK })).toBeNull();
		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		const pending = screen.getByRole("button", { name: "messageList.errorBlock.resuming" }) as HTMLButtonElement;
		expect(pending.disabled).toBe(true);

		act(() => store.set(activeSessionStreamingAtom, true));
		await act(async () => finish());
		expect((screen.getByRole("button", { name: RESUME }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("会话已有新回复后，迟到的恢复拒绝不能覆盖新回复或激活旧卡", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { fail } = deferResume();
		showConversation([failure]);
		await act(async () => screen.getByRole("button", { name: RESUME }).click());
		await act(replyWith("New response"));
		await act(async () => fail(new Error("Session is busy")));
		expect(screen.getByText("New response")).toBeTruthy();
		expect(screen.queryByText("messageList.errorBlock.kinds.unknown.title")).toBeNull();
		expect((screen.getByRole("button", { name: RESUME }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("shows a rejected resume as an error card and lets the user try again", async () => {
		session.resumeAfterFailure.mockRejectedValueOnce(new Error("Session is busy"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		// The rejection becomes the newest error card; resume moves to it and is usable again.
		expect(screen.getByText("messageList.errorBlock.kinds.unknown.title")).toBeTruthy();
		const offered = screen.getAllByRole("button", { name: RESUME }) as HTMLButtonElement[];
		expect(offered.map((button) => button.disabled)).toEqual([true, false]);
		expect(screen.queryByText("Session resumed")).toBeNull();
		await act(async () => offered[1]?.click());
		expect(screen.getByText("Session resumed")).toBeTruthy();
	});

	it("无 turnId 的运行时错误在自动重试结束后仍可手动恢复", async () => {
		showConversation([]);
		act(reportNetworkError);
		expect(screen.getByText("messageList.errorBlock.kinds.network.title")).toBeTruthy();
		await act(async () => screen.getByRole("button", { name: RESUME }).click());
		expect(screen.getByText("Session resumed")).toBeTruthy();
	});

	it("未送达错误只重发匹配的原输入，重复上报的同一错误仍显示一张卡", async () => {
		showConversation([failure]);
		const submit = async () => {
			dispatchConversationFeed({ type: "user.updated", id: "u2", patch: { deliveryPhase: "completed" } }, store);
		};
		act(() => {
			const message = createConversationUserMessage({ id: "u2", text: "检查日志", deliveryPhase: "pending" });
			dispatchConversationFeed({ type: "user.sent", message }, store);
			dispatchConversationFeed({ type: "error.appended", message: "fetch failed", timestamp: 2 }, store);
		});
		const cards = screen.getAllByRole("button", { name: RESUME }) as HTMLButtonElement[];
		expect(cards.map((button) => button.disabled)).toEqual([true, true]);
		act(() => reportUndeliveredPrompt(RUNTIME_ID, "u2", "fetch failed", submit, undefined, store));
		act(reportNetworkError);
		expect(screen.getAllByRole("button", { name: RESUME })).toHaveLength(2);
		expect(cards.map((button) => button.disabled)).toEqual([true, false]);
		await act(async () => cards[1]?.click());
		expect(screen.queryByText("Session resumed")).toBeNull();
		expect(screen.getAllByText("检查日志")).toHaveLength(1);
		expect(screen.queryByText("messageList.errorBlock.kinds.network.title")).toBeNull();
	});

	it("历史加载等本地操作报错不能触发模型重试", () => {
		showConversation([{ type: "text", id: "t", text: "Done" }]);
		act(() => dispatchConversationFeed({ type: "error.appended", message: "offline", timestamp: 3 }, store));
		expect((screen.getByRole("button", { name: RESUME }) as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryByRole("button", { name: FAILED_MARK })).toBeNull();
	});

	it("resumes a batch task session through its project scheduler", async () => {
		store.set(batchProjectsAtom, [
			{
				id: "/batch/project",
				name: "Batch",
				prompt: "Summarize",
				concurrency: 1,
				tasks: [
					{
						id: "task-1",
						name: "a.md",
						cwd: "/batch/project/a",
						sourcePath: "/docs/a.md",
						status: "failed",
						sessionId: RUNTIME_ID,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				createdAt: 1,
				updatedAt: 1,
			},
		]);
		const projects = store.get(batchProjectsAtom);
		store.set(batchProjectsAtom, projects.map((project) => ({
			...project, tasks: project.tasks.map((task) => ({ ...task, status: "pending" as const })),
		})));
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading a.md" }, failure]);
		expect((screen.getByRole("button", { name: RESUME }) as HTMLButtonElement).disabled).toBe(true);
		act(() => store.set(batchProjectsAtom, projects));

		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		expect(screen.getByText("Batch task resumed")).toBeTruthy();
		expect(screen.queryByText("Session resumed")).toBeNull();
	});

	it("会话仍在运行时保留禁用按钮，空闲后可直接恢复", async () => {
		store.set(runningSessionPathsAtom, new Set([SESSION_PATH]));
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		const button = screen.getByRole("button", { name: RESUME }) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		button.click();
		expect(screen.queryByText("Session resumed")).toBeNull();

		// The host releases the session: the same card can now resume the request.
		act(() => store.set(runningSessionPathsAtom, new Set()));
		await act(async () => screen.getByRole("button", { name: RESUME }).click());
		expect(screen.getByText("Session resumed")).toBeTruthy();
	});

	it("offers nothing after the user stopped the reply", () => {
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }], "aborted");

		expect(screen.queryByRole("button", { name: RESUME })).toBeNull();
		expect(screen.queryByRole("button", { name: FAILED_MARK })).toBeNull();
	});
});
