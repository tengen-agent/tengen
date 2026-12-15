// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import { Fragment, type ReactNode, useState } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerHistoryPlaceholder, setHistorySource, type HistoryRowSource } from "../../services/history-window-view";
import { MessageTimeline } from "./MessageTimeline";
import type { ChatConversationItem } from "./types";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			const labels: Record<string, string> = {
				"messageList.navigation.title": "Questions",
				"messageList.navigation.description": "Every question in this conversation.",
				"messageList.navigation.totalLabel": "Total",
				"messageList.navigation.count": `${values?.count}`,
				"messageList.navigation.currentLabel": "You're at",
				"messageList.navigation.current": `No. ${values?.turnNumber}`,
				"messageList.navigation.open": "View questions",
				"messageList.navigation.close": "Close question list",
				"messageList.navigation.searchLabel": "Search questions",
				"messageList.navigation.searchPlaceholder": "Search questions",
				"messageList.navigation.noResults": "No matching questions",
				"messageList.navigation.jumpTo": `Jump to ${values?.preview}`,
				"messageList.navigation.emptyUser": "(No text)",
			};
			return labels[key] ?? key;
		},
	}),
}));

vi.mock("@shared/shortcuts", () => ({
	useShortcutScope: () => undefined,
}));

vi.mock("react-virtuoso", () => ({
	Virtuoso: ({
		data,
		itemContent,
	}: {
		data: Array<{ id: string }>;
		itemContent: (index: number, entry: { id: string }) => ReactNode;
	}) => (
		<div>
			{data.map((entry, index) => (
				<Fragment key={entry.id}>{itemContent(index, entry)}</Fragment>
			))}
		</div>
	),
}));

beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

function conversation(turns: number): ChatConversationItem[] {
	return Array.from({ length: turns }).flatMap((_, index) => [
		createConversationUserMessage({ id: `user-${index}`, text: index === 5 ? "Find the launch plan" : `Question ${index}` }),
		createConversationAgentMessage({ id: `assistant-${index}`, text: `Answer ${index}`, blocks: [] }),
	]);
}

/** 像会话页一样把跳转结果回灌给时间线，并把当前所在的消息位置显示出来供断言。 */
function NavigableTimeline({
	initialIndex = 0,
	turns = 8,
	messages = conversation(turns),
}: {
	initialIndex?: number;
	turns?: number;
	messages?: readonly ChatConversationItem[];
}) {
	const [target, setActiveIndex] = useState<number>();
	const activeIndex = target ?? initialIndex;
	return (
		<>
			<MessageTimeline activeMessageIndex={activeIndex} messages={messages} onNavigate={setActiveIndex} />
			<output aria-label="Active message">{activeIndex}</output>
		</>
	);
}

function WindowTimeline({ search }: { search: HistoryRowSource["search"] }) {
	const [activeIndex, setActiveIndex] = useState(0);
	const [messages] = useState(() => {
		const rows = conversation(10);
		rows[3] = createConversationAgentMessage({ id: "assistant-1", blocks: [] });
		rows[8] = createConversationUserMessage({ id: "user-4", text: "Older request" });
		const source = { search, complete: async (items: readonly ChatConversationItem[]) => items };
		for (const row of [rows[3], rows[8]]) {
			registerHistoryPlaceholder(row, 140, () => undefined);
			setHistorySource(row, source);
		}
		return rows;
	});
	return (
		<>
			<MessageTimeline activeMessageIndex={activeIndex} messages={messages} onNavigate={setActiveIndex} />
			<output aria-label="Active message">{activeIndex}</output>
		</>
	);
}

function activeMessage(): string | null {
	return screen.getByRole("status", { name: "Active message" }).textContent;
}

describe("MessageTimeline", () => {
	it("shows the first question before a reply and jumps back from the active long answer", async () => {
		const question = createConversationUserMessage({ id: "q", text: "Review the changes" });
		const { rerender } = render(<NavigableTimeline messages={[]} />);
		expect(screen.queryByRole("navigation")).toBeNull();
		rerender(<NavigableTimeline messages={[question]} />);
		expect(screen.getByRole("button", { name: "View questions" })).toBeTruthy();
		const reply = createConversationAgentMessage({ id: "a", text: "Long answer. ".repeat(2000), blocks: [] });
		rerender(<NavigableTimeline initialIndex={1} messages={[question, reply]} />);
		expect(activeMessage()).toBe("1");
		const tick = screen.getByRole("button", { name: "Jump to Review the changes" });
		expect(tick.getAttribute("aria-current")).toBe("location");
		await userEvent.click(tick);
		expect(activeMessage()).toBe("0");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps only user ticks but can still search replies preceding the first input", async () => {
		const rows: ChatConversationItem[] = [
			{ id: "compact", kind: "event", event: { kind: "compaction", summary: "summary" } },
			createConversationAgentMessage({ id: "a", text: "Introduction", blocks: [] }),
		];
		const { rerender } = render(<NavigableTimeline initialIndex={1} messages={rows} />);
		expect(screen.queryByRole("navigation")).toBeNull();
		const input = createConversationUserMessage({ id: "u", text: "" });
		rerender(<NavigableTimeline messages={[...rows, input]} />);
		expect(screen.getAllByRole("button", { name: /^Jump to / })).toHaveLength(1);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Jump to (No text)" }));
		expect(activeMessage()).toBe("2");
		await user.click(screen.getByRole("button", { name: "View questions" }));
		await user.type(screen.getByRole("searchbox"), "intro{Enter}");
		expect(activeMessage()).toBe("1");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("navigates between questions in a short conversation", async () => {
		render(<NavigableTimeline turns={7} initialIndex={13} />);
		expect(screen.getAllByRole("button", { name: /^Jump to / })).toHaveLength(7);
		await userEvent.click(screen.getByRole("button", { name: "Jump to Question 2" }));
		expect(activeMessage()).toBe("4");
	});

	it("keeps the question list closed until the outline is opened", () => {
		render(<MessageTimeline activeMessageIndex={0} messages={conversation(8)} onNavigate={vi.fn()} />);

		expect(screen.getByRole("button", { name: "View questions" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Jump to Question 0" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Question 0" })).toBeNull();
		expect(screen.queryByRole("searchbox", { name: "Search questions" })).toBeNull();
	});

	it("shows user questions rather than a turn-by-turn role list", async () => {
		render(<MessageTimeline activeMessageIndex={0} messages={conversation(8)} onNavigate={vi.fn()} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));

		expect(screen.getByRole("button", { name: "Question 0" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Find the launch plan" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Answer 0" })).toBeNull();
		expect(screen.queryByText("Turn 1")).toBeNull();
	});

	it("filters by full conversation text and closes the stage after jumping to the match", async () => {
		render(<NavigableTimeline />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		await user.type(screen.getByRole("searchbox", { name: "Search questions" }), "Answer 5");

		const match = screen.getByRole("button", { name: "Find the launch plan Answer 5" });
		expect(screen.queryByRole("button", { name: "Question 1" })).toBeNull();

		await user.click(match);
		expect(activeMessage()).toBe("11");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("finds offscreen questions and replies, retains local hits and jumps to original item positions", async () => {
		const queries: string[] = [];
		render(<WindowTimeline search={async (term) => {
			queries.push(term);
			return new Map([["assistant-1", "Launch from history"], ["user-4", "Older request for LAUNCH"]]);
		}} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		const input = screen.getByRole("searchbox");
		await user.type(input, "  ");
		expect(queries).toEqual([]);
		await user.type(input, "launch");
		expect(screen.getByRole("button", { name: "Find the launch plan" })).toBeTruthy();
		const answer = await screen.findByRole("button", { name: "Question 1 Launch from history" });
		expect(screen.getByRole("button", { name: "Older request for LAUNCH" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Find the launch plan" })).toBeTruthy();
		expect(queries).toEqual(["launch"]);
		await user.click(answer);
		expect(activeMessage()).toBe("3");
		await user.click(screen.getByRole("button", { name: "View questions" }));
		expect(screen.getByRole("button", { name: "Older request" })).toBeTruthy();
		await user.type(screen.getByRole("searchbox"), "launch");
		await user.click(await screen.findByRole("button", { name: "Older request for LAUNCH" }));
		expect(activeMessage()).toBe("8");
	});

	it("discards late matches and falls back to the existing outline on search failure", async () => {
		let finish: ((matches: Map<string, string>) => void) | undefined;
		const failed: string[] = [];
		render(<WindowTimeline search={async (term) => {
			if (term === "old") return new Promise(resolve => { finish = resolve; });
			if (term === "launch") {
				failed.push(term);
				throw new Error("history unavailable");
			}
			return new Map([["assistant-1", "Current result"]]);
		}} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		const input = screen.getByRole("searchbox");
		fireEvent.input(input, { target: { value: "old" } });
		await waitFor(() => expect(finish).toBeTypeOf("function"));
		fireEvent.input(input, { target: { value: "current" } });
		await screen.findByRole("button", { name: "Question 1 Current result" });
		await act(async () => finish?.(new Map([["user-4", "old result"]])));
		expect(screen.getByRole("button", { name: "Question 1 Current result" })).toBeTruthy();
		expect(screen.queryByText("old result")).toBeNull();
		fireEvent.input(input, { target: { value: "launch" } });
		await waitFor(() => expect(failed).toEqual(["launch"]));
		expect(screen.queryByText("Current result")).toBeNull();
		await user.keyboard("{Enter}");
		expect(activeMessage()).toBe("10");
	});

	it("jumps to the first match when Enter is pressed in the search field", async () => {
		render(<NavigableTimeline />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		await user.type(screen.getByRole("searchbox", { name: "Search questions" }), "launch{Enter}");

		expect(activeMessage()).toBe("10");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("marks the question being read and states where it sits", async () => {
		render(<MessageTimeline activeMessageIndex={6} messages={conversation(8)} onNavigate={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "View questions" }));

		const dialog = screen.getByRole("dialog", { name: "Questions" });
		expect(screen.getByRole("button", { name: "Question 3" }).getAttribute("aria-current")).toBe("location");
		expect(screen.getByRole("button", { name: "Question 2" }).getAttribute("aria-current")).toBeNull();
		expect(dialog.textContent).toContain("Total8");
		expect(dialog.textContent).toContain("You're atNo. 4");
	});

	it("keeps enough question text on a rail tick to preview several lines", () => {
		const question =
			"请帮我检查登录页提交后白屏的问题，控制台会出现 hydration mismatch，并对照最近一次改动里表单校验、错误边界和路由守卫的先后顺序，给出可以落地的修复建议。";
		const messages = Array.from({ length: 8 }).flatMap((_, index) => [
			createConversationUserMessage({ id: `user-${index}`, text: index === 0 ? question : `Question ${index}` }),
			createConversationAgentMessage({ id: `assistant-${index}`, text: `Answer ${index}`, blocks: [] }),
		]);
		render(<MessageTimeline activeMessageIndex={0} messages={messages} onNavigate={vi.fn()} />);

		expect(
			screen.getByRole("button", { name: /Jump to 请帮我检查登录页提交后白屏的问题/ }).textContent,
		).toContain("给出可以落地的修复建议");
	});

	it("jumps from a rail tick without opening the outline list", async () => {
		render(<NavigableTimeline initialIndex={6} />);

		await userEvent.click(screen.getByRole("button", { name: "Jump to Question 0" }));
		expect(activeMessage()).toBe("0");
		expect(screen.queryByRole("searchbox", { name: "Search questions" })).toBeNull();
	});

	it("closes the stage from its close button and returns focus to the rail", async () => {
		render(<MessageTimeline activeMessageIndex={0} messages={conversation(8)} onNavigate={vi.fn()} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search questions" }));

		await user.click(screen.getByRole("button", { name: "Close question list" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "View questions" }));
	});

	it("closes the stage on Escape and clears the search", async () => {
		render(<MessageTimeline activeMessageIndex={0} messages={conversation(8)} onNavigate={vi.fn()} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "View questions" }));
		await user.type(screen.getByRole("searchbox", { name: "Search questions" }), "launch");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();

		await user.click(screen.getByRole("button", { name: "View questions" }));
		expect((screen.getByRole("searchbox", { name: "Search questions" }) as HTMLInputElement).value).toBe("");
	});
});
