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
});

describe("continuing a conversation after its request failed", () => {
	it("marks the prompt as failed when the request failed before any reply, and sends it again after confirming", async () => {
		showConversation([failure]);

		expect(screen.queryByRole("button", { name: RESUME })).toBeNull();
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

	it("offers resume on the error card when the reply did work before failing", async () => {
		let settle: () => void = () => {};
		session.resumeAfterFailure.mockReturnValue(
			new Promise<void>((resolve) => {
				settle = resolve;
			}),
		);
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		expect(screen.queryByRole("button", { name: FAILED_MARK })).toBeNull();
		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		const pending = screen.getByRole("button", { name: "messageList.errorBlock.resuming" }) as HTMLButtonElement;
		expect(pending.disabled).toBe(true);

		// The resumed Turn starts: nothing is offered while it runs.
		act(() => store.set(activeSessionStreamingAtom, true));
		expect(screen.queryByRole("button", { name: /messageList\.errorBlock\.resum/ })).toBeNull();
		await act(async () => settle());
	});

	it("shows a rejected resume as an error card and lets the user try again", async () => {
		session.resumeAfterFailure.mockRejectedValueOnce(new Error("Session is busy"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		// The rejection becomes the newest error card; resume moves to it and is usable again.
		expect(screen.getByText("messageList.errorBlock.kinds.unknown.title")).toBeTruthy();
		const offered = screen.getAllByRole("button", { name: RESUME }) as HTMLButtonElement[];
		expect(offered).toHaveLength(1);
		expect(offered[0]?.disabled).toBe(false);
		expect(screen.queryByText("Session resumed")).toBeNull();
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
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading a.md" }, failure]);

		await act(async () => screen.getByRole("button", { name: RESUME }).click());

		expect(screen.getByText("Batch task resumed")).toBeTruthy();
		expect(screen.queryByText("Session resumed")).toBeNull();
	});

	it("hides resume while the host still reports the session running, and offers it once running clears", async () => {
		store.set(runningSessionPathsAtom, new Set([SESSION_PATH]));
		showConversation([{ type: "text", id: "a1:text:0", text: "Reading the parser sources" }, failure]);

		// Host still reports the session as running: resume is withheld until the turn settles.
		expect(screen.queryByRole("button", { name: RESUME })).toBeNull();

		// Host broadcasts running=false after the failure finishes: resume appears immediately and works.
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
