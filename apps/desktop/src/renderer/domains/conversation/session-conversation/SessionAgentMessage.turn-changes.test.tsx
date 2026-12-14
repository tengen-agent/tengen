// @vitest-environment jsdom
import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import {
	activeSessionAtom,
	chatDisplayPreferencesAtom,
	type ChatConversationItem,
	liveTurnChangesByRuntimeAtom,
} from "@shared/store/atoms";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAssistantMessage, type AssistantMessageEvent } from "@tengen/ai";
import type { SessionEvent, TurnFileChangesRecord } from "@tengen/runtime-core";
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
		t: (key: string, params?: Record<string, unknown>) =>
			params ? `${key}:${JSON.stringify(params)}` : key,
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

const TURN_CHANGES: TurnFileChangesRecord = {
	schemaVersion: 1,
	turnId: "turn-1",
	cwd: "/repo",
	additions: 12,
	deletions: 3,
	files: [
		{
			path: "server_game/PvpBattleVersion.go",
			status: "M",
			additions: 2,
			deletions: 1,
			binary: false,
			beforeBlobId: "a".repeat(64),
			afterBlobId: "b".repeat(64),
			beforeHash: "a".repeat(64),
			afterHash: "b".repeat(64),
			reversible: true,
		},
		{
			path: "server_game/PvpServiceChallenge_test.go",
			status: "M",
			additions: 10,
			deletions: 2,
			binary: false,
			beforeBlobId: "c".repeat(64),
			afterBlobId: "d".repeat(64),
			beforeHash: "c".repeat(64),
			afterHash: "d".repeat(64),
			reversible: true,
		},
	],
};

let store = createStore();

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
	bindConversationFeed("runtime-1", store);
	resetTurnReviewHydrationForTest();
	(window as unknown as { tengen: unknown }).tengen = {
		messageAnnotations: {
			list: vi.fn().mockResolvedValue([]),
			onChanged: () => () => {},
		},
		models: {
			get: vi.fn().mockResolvedValue([]),
			fetchRemote: vi.fn().mockResolvedValue([]),
		},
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

it("projects streamed edit counts into the tool row and both process headers, then settles by tool result", async () => {
	store.set(chatDisplayPreferencesAtom, {
		...store.get(chatDisplayPreferencesAtom),
		processDisplayMode: "collapsed",
		smoothStreaming: false,
	});
	let sequence = 0;
	type EventInput = SessionEvent extends infer Event
		? Event extends SessionEvent
			? Omit<Event, "sessionId" | "eventId" | "schemaVersion" | "timestamp" | "sequence">
			: never
		: never;
	function send(event: EventInput) {
		sequence += 1;
		act(() => dispatchConversationFeed({
			type: "runtime.events",
			runtimeId: "runtime-1",
			events: [{ ...event, sequence, schemaVersion: 1, sessionId: "runtime-1", eventId: String(sequence), timestamp: sequence }],
		}, store));
	}
	function assistant(event: AssistantMessageEvent) {
		send({ ...event, channel: "assistant", source: "agent", turnId: "turn-1", modelCallIndex: 0 });
	}
	function argumentsDelta(toolCallId: string, name: string, args: Record<string, unknown>) {
		const partial = createAssistantMessage({ api: "openai-completions", provider: "test", model: "test" });
		partial.content.push({ type: "toolCall", id: toolCallId, name, arguments: args });
		assistant({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial });
	}
	function endEdit(toolCallId: string, isError: boolean) {
		const diff = [
			...Array.from({ length: 45 }, (_, index) => `+${index + 1} new`),
			...Array.from({ length: 14 }, (_, index) => `-${index + 1} old`),
		].join("\n");
		send({
			channel: "runtime", source: "tool", type: "tool.end", toolCallId, toolName: "edit", isError,
			result: { content: [{ type: "text", text: isError ? "Edit rejected" : "Edited" }], ...(isError ? {} : { details: { diff } }) },
			generationStartedAt: 1000, generationEndedAt: 11000,
			startedAt: 11500, durationMs: 50, phases: [],
		});
	}

	const { container } = render(
		<Provider store={store}>
			<SessionConversation sessionId="/history/session-1.jsonl" workspace={{ id: "/repo", cwd: "/repo", runtimeIds: ["runtime-1"] }} />
		</Provider>,
	);
	send({ channel: "runtime", source: "runtime-core", type: "conversation.turn.started", turnId: "turn-1" });
	argumentsDelta("stage", "progress", { label: "更新测试" });
	argumentsDelta("edit-1", "edit", { path: "a.ts", edits: [{ oldText: "start", oldEndText: "end", newText: "one\ntwo" }] });
	const badges = () => Array.from(container.querySelectorAll('[data-slot="tool-call-diff-stats"]'));
	expect(badges()).toHaveLength(3);
	expect(container.querySelectorAll("[data-execution-icon='edit'][data-active]")).toHaveLength(3);
	for (const badge of badges()) {
		expect(badge.textContent).toBe("≈+2");
		expect(badge.getAttribute("aria-label")).toContain("estimatedDiffCounts");
	}
	const liveTotal = badges()[0];

	argumentsDelta("edit-1", "edit", { path: "a.ts", edits: [{ oldText: "start", oldEndText: "end", newText: "one\ntwo\nthree" }] });
	expect(badges().map((badge) => badge.getAttribute("aria-label"))).toEqual([
		expect.stringContaining('+3'), expect.stringContaining('+3'), expect.stringContaining('+3'),
	]);
	endEdit("edit-1", false);
	expect(screen.getByText("10.6s")).toBeTruthy();
	expect(container.querySelector("[data-execution-icon='edit'][data-active]")).toBeNull();
	expect(badges().map((badge) => badge.getAttribute("aria-label"))).toEqual([
		expect.stringContaining('+45 −14'), expect.stringContaining('+45 −14'), expect.stringContaining('+45 −14'),
	]);

	argumentsDelta("edit-2", "edit", { path: "a.ts", edits: [{ oldText: "start", oldEndText: "end", newText: "four\nfive" }] });
	expect(badges()[0]?.textContent).toContain("+47");
	endEdit("edit-2", true);
	argumentsDelta("stage-2", "progress", { label: "写入说明" });
	argumentsDelta("write-1", "write", { path: "readme.md", content: "line\n" });
	send({
		channel: "runtime", source: "tool", type: "tool.end", toolCallId: "write-1", toolName: "write", isError: false,
		result: { details: { additions: 2, deletions: 0 } }, startedAt: 0, durationMs: 1, phases: [],
	});
	const partial = createAssistantMessage({ api: "openai-completions", provider: "test", model: "test" });
	assistant({ type: "text_delta", contentIndex: 0, delta: "完成。", partial });
	send({ channel: "runtime", source: "runtime-core", type: "conversation.turn.completed", turnId: "turn-1", stopReason: "stop" });

	const total = screen.getByRole("button", { name: /assistantFoldTip.work.expand/ });
	expect(total.querySelector('[data-slot="tool-call-diff-stats"]')).toBe(liveTotal);
	expect(total.querySelector('[data-slot="tool-call-diff-stats"]')?.getAttribute("aria-label")).toContain("+47 −14");
	const user = userEvent.setup();
	await user.click(total);
	const stageHeader = screen.getByRole("button", { name: /更新测试/ });
	expect(stageHeader.textContent).toContain("+45−14");
	const secondStage = screen.getByRole("button", { name: /写入说明/ });
	expect(secondStage.querySelector('[data-slot="tool-call-diff-stats"]')?.textContent).toBe("+2");
	for (const [header, count] of [[total, "+47"], [stageHeader, "+45"]] as const) {
		const text = header.textContent ?? "";
		expect(text.indexOf("processSummary.toolCount")).toBeLessThan(text.indexOf(count));
		expect(text.indexOf(count)).toBeLessThan(text.indexOf("processSummary.errorCount"));
	}
	await user.click(stageHeader);
	expect(stageHeader.getAttribute("aria-expanded")).toBe("true");
	expect(screen.getByRole("img", { name: /toolCall.diffCounts.*\+45 −14/ })).toBeTruthy();
	await user.click(screen.getAllByText("10.6s")[0]);
	expect(screen.getByText("toolCall.total 10.550s")).toBeTruthy();
	expect(screen.getByText("toolCall.generation 10.000s")).toBeTruthy();
	expect(screen.getByText("toolCall.waiting 0.500s")).toBeTruthy();
	expect(screen.getByText("toolCall.execution 0.050s")).toBeTruthy();
	await user.click(stageHeader);
	expect(stageHeader.getAttribute("aria-expanded")).toBe("false");
	expect(stageHeader.textContent).toContain("+45−14");
});

describe("SessionConversation TurnChangesCard mounting", () => {
	it("renders TurnChangesCard on completed replies in active sessions", () => {
		store.set(activeSessionAtom, {
			runtimeId: "runtime-1",
			sessionPath: "/history/session-1.jsonl",
			cwd: "/repo",
		});
		store.set(liveTurnChangesByRuntimeAtom, {
			"runtime-1": {
				"turn-1": TURN_CHANGES,
			},
		});
		dispatchConversationFeed(
			{
				type: "history.loaded",
				runtimeId: "runtime-1",
				revision: 1,
				items: [
					createConversationUserMessage({ id: "u1", entryId: "u1", text: "修复版本常量" }),
					createConversationAgentMessage({
						id: "a1",
						entryId: "a1",
						turnId: "turn-1",
						text: "已在后端修复。",
						blocks: [{ type: "text", id: "t1", text: "已在后端修复。" }],
						phase: "completed",
					}),
				],
			},
			store,
		);

		const { container } = render(
			<Provider store={store}>
				<SessionConversation
					sessionId="/history/session-1.jsonl"
					workspace={{ id: "/repo", cwd: "/repo", runtimeIds: ["runtime-1"] }}
				/>
			</Provider>,
		);

		expect(screen.getByText("已在后端修复。")).toBeTruthy();
		expect(container.querySelector('[data-turn-changes-card="turn-1"]')).not.toBeNull();
		expect(screen.getByText("PvpBattleVersion.go")).toBeTruthy();
		expect(screen.getByText("PvpServiceChallenge_test.go")).toBeTruthy();
	});
});
