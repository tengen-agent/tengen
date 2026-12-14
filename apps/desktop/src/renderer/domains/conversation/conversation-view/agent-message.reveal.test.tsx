// @vitest-environment jsdom

import { type ContentBlock, createConversationAgentMessage } from "@shared/conversation";
import { type ChatConversationItem, chatDisplayPreferencesAtom } from "@shared/store/atoms";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { atom, createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMessageRevealStore } from "../hooks/useMessageReveal";
import { AgentMessage } from "./agent-message";
import { ConversationFeedContext, createConversationFeed } from "./feed";
import { ConversationMessageScope } from "./message-scope";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => {
			if (key.startsWith("messageList.assistantFoldTip.work.")) return "运行完成";
			if (key === "messageList.progressGroup.thinkingLabel") return "思考";
			return key;
		},
	}),
}));
vi.mock("@shared/components/BotAvatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/MessageCardsHost", () => ({ MessageCardsHost: () => null }));

const MESSAGE_ID = "a-reveal";
const THINKING_START = "先确认问题出在哪一层。".repeat(12);
const THINKING_END = "最后确认：思考的结尾也要被看到。";
const ANSWER = "根因在显示层，已经修复。";
const SECOND_THINKING = "再看一下调用方。";
const LATER = "之后到达的补充说明。".repeat(10);

type Phase = "streaming" | "completed" | "aborted";

function reply(phase: Phase, blocks: ContentBlock[]) {
	return createConversationAgentMessage({
		id: MESSAGE_ID,
		phase,
		text: blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		blocks,
		...(phase === "streaming" ? {} : { durationSeconds: 4 }),
	});
}

function Row({
	message,
	streaming,
	children,
}: {
	readonly message: ReturnType<typeof reply>;
	readonly streaming: boolean;
	readonly children: ReactNode;
}) {
	const feed = createConversationFeed({
		key: "conversation",
		items: atom<readonly ChatConversationItem[]>([message]),
		predicting: atom(false),
		streaming: atom(streaming),
		workspace: { id: "/repo", cwd: "/repo", runtimeIds: [] },
	});
	return (
		<ConversationFeedContext.Provider value={feed}>
			<ConversationMessageScope row={{ message, index: 0, isTail: true, isLastUserMessage: false }}>
				{children}
			</ConversationMessageScope>
		</ConversationFeedContext.Provider>
	);
}

function mountReply(store = createStore(), initial: { message: ReturnType<typeof reply>; streaming: boolean } = {
	message: reply("streaming", []),
	streaming: true,
}) {
	const view = (message: ReturnType<typeof reply>, streaming: boolean) => (
		<Provider store={store}>
			<Row message={message} streaming={streaming}>
				<AgentMessage.Root>
					<AgentMessage.Fold />
					<AgentMessage.Content />
					<AgentMessage.Actions>
						<AgentMessage.ActionBar>
							<AgentMessage.CopyAction />
						</AgentMessage.ActionBar>
					</AgentMessage.Actions>
				</AgentMessage.Root>
			</Row>
		</Provider>
	);
	const rendered = render(view(initial.message, initial.streaming));
	return {
		container: rendered.container,
		unmount: () => rendered.unmount(),
		deliver: (message: ReturnType<typeof reply>, streaming: boolean) =>
			act(() => {
				rendered.rerender(view(message, streaming));
			}),
	};
}

function advance(ms: number): void {
	act(() => {
		vi.advanceTimersByTime(ms);
	});
}

function shownText(container: HTMLElement): string {
	return container.textContent ?? "";
}

function foldButton(): HTMLElement | null {
	return screen.queryByRole("button", { name: /运行完成/ });
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
		window.setTimeout(() => callback(Date.now()), 16),
	);
	vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	resetMessageRevealStore();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("AgentMessage 流式显示节奏", () => {
	it("思考的第一段大块到达时逐步显示，而不是一次整段出现", () => {
		const { container, deliver } = mountReply();
		deliver(reply("streaming", [{ type: "thinking", id: "th-1", text: THINKING_START }]), true);

		expect(shownText(container)).not.toContain(THINKING_START);
		advance(300);
		const partway = shownText(container);
		expect(partway).not.toContain(THINKING_START);
		expect(partway).toContain(THINKING_START.slice(0, 10));

		advance(3000);
		expect(shownText(container)).toContain(THINKING_START);
	});

	it("思考推进中出现正文与结束信号时：思考与正文同时逐字推进，全部放完后再折叠过程并出现页脚", () => {
		const { container, deliver } = mountReply();
		deliver(reply("streaming", [{ type: "thinking", id: "th-1", text: THINKING_START }]), true);
		advance(200);

		// 思考还在推进时，最后一段思考、正文与回合结束到达。
		deliver(
			reply("completed", [
				{ type: "thinking", id: "th-1", text: `${THINKING_START}${THINKING_END}` },
				{ type: "text", id: "tx-1", text: ANSWER },
			]),
			false,
		);
		const thinkingToggle = screen.getByRole("button", { name: "思考" });
		expect(thinkingToggle.getAttribute("aria-expanded")).toBe("true");
		expect(foldButton()).toBeNull();
		expect(screen.queryByRole("button", { name: "messageList.copyButton.copy" })).toBeNull();

		// 思考尚未放完的同时，正文已经开始出现并推进。
		let sawBothAdvancing = false;
		let elapsed = 0;
		while (elapsed < 2000) {
			advance(16);
			elapsed += 16;
			const current = shownText(container);
			if (
				!current.includes(THINKING_END) &&
				current.includes(ANSWER.slice(0, 2)) &&
				thinkingToggle.getAttribute("aria-expanded") === "true"
			) {
				sawBothAdvancing = true;
				break;
			}
		}
		expect(sawBothAdvancing).toBe(true);
		expect(foldButton()).toBeNull();

		const answerBody = Array.from(container.querySelectorAll(".markdown-body")).find((node) =>
			node.textContent?.startsWith(ANSWER.slice(0, 2)),
		);
		expect(answerBody).toBeTruthy();

		advance(2500);
		expect(shownText(container)).toContain(ANSWER);
		// 折叠过程时正文保持原位挂载，不重建。
		expect(answerBody?.isConnected).toBe(true);
		const fold = foldButton();
		expect(fold?.getAttribute("aria-expanded")).toBe("false");
		expect(screen.getByRole("button", { name: "messageList.copyButton.copy" })).toBeTruthy();

		// 展开过程后再点开思考，看到的是完整思考，没有「事后补上」的内容。
		fireEvent.click(fold as HTMLElement);
		fireEvent.click(screen.getByRole("button", { name: "思考" }));
		advance(300);
		expect(shownText(container)).toContain(`${THINKING_START}${THINKING_END}`);
	});

	it("思考推进中出现工具调用时：工具调用立刻显示，思考同时继续展开推进，放完后再自动收起", () => {
		const { container, deliver } = mountReply();
		deliver(reply("streaming", [{ type: "thinking", id: "th-1", text: THINKING_START }]), true);
		advance(150);
		expect(shownText(container)).not.toContain(THINKING_START);

		deliver(
			reply("streaming", [
				{ type: "thinking", id: "th-1", text: `${THINKING_START}${THINKING_END}` },
				{
					type: "tool_call",
					toolCallId: "tc-edit-1",
					toolName: "edit",
					args: { path: "src/app.ts" },
					status: "pending",
				},
			]),
			true,
		);
		advance(40);

		// 思考还没放完，但工具调用已经可见，且思考块保持展开持续推进。
		expect(shownText(container)).toContain("app.ts");
		expect(shownText(container)).not.toContain(THINKING_END);
		const thinkingToggle = screen.getByRole("button", { name: "思考" });
		expect(thinkingToggle.getAttribute("aria-expanded")).toBe("true");

		// 思考放完后自动收起，工具调用仍在。
		advance(3000);
		expect(thinkingToggle.getAttribute("aria-expanded")).toBe("false");
		expect(shownText(container)).toContain("app.ts");
	});

	it("用户中止时立即显示已到达的全部内容", () => {
		const { container, deliver } = mountReply();
		deliver(reply("streaming", [{ type: "text", id: "tx-1", text: `${ANSWER}${THINKING_START}` }]), true);
		expect(shownText(container)).not.toContain(THINKING_START);

		deliver(reply("aborted", [{ type: "text", id: "tx-1", text: `${ANSWER}${THINKING_START}` }]), false);
		expect(shownText(container)).toContain(`${ANSWER}${THINKING_START}`);
	});

	it("切回正在运行的会话：离开期间到达的过程直接显示，不再逐段重放；之后到达的内容照常逐步显示", () => {
		const left = mountReply();
		left.deliver(reply("streaming", [{ type: "thinking", id: "th-1", text: THINKING_START }]), true);
		advance(300);
		left.unmount();

		const arrived: ContentBlock[] = [
			{ type: "thinking", id: "th-1", text: `${THINKING_START}${THINKING_END}` },
			{ type: "thinking", id: "th-2", text: SECOND_THINKING },
			{ type: "text", id: "tx-1", text: ANSWER },
		];
		const back = mountReply(createStore(), { message: reply("streaming", arrived), streaming: true });
		expect(shownText(back.container)).toContain(ANSWER);

		back.deliver(
			reply("streaming", [...arrived.slice(0, -1), { type: "text", id: "tx-1", text: `${ANSWER}${LATER}` }]),
			true,
		);
		expect(shownText(back.container)).not.toContain(LATER);
		advance(3000);
		expect(shownText(back.container)).toContain(LATER);
	});

	it("离开期间回复已结束：切回时直接显示完整回复与折叠后的过程", () => {
		const left = mountReply();
		left.deliver(reply("streaming", [{ type: "thinking", id: "th-1", text: THINKING_START }]), true);
		advance(300);
		left.unmount();

		const back = mountReply(createStore(), {
			message: reply("completed", [
				{ type: "thinking", id: "th-1", text: `${THINKING_START}${THINKING_END}` },
				{ type: "text", id: "tx-1", text: ANSWER },
			]),
			streaming: false,
		});
		expect(shownText(back.container)).toContain(ANSWER);
		expect(foldButton()?.getAttribute("aria-expanded")).toBe("false");
	});

	it("没有留下放字进度的运行中回复重新挂载时，已有的多段过程也直接显示", () => {
		const back = mountReply(createStore(), {
			message: reply("streaming", [
				{ type: "thinking", id: "th-1", text: SECOND_THINKING },
				{ type: "text", id: "tx-1", text: ANSWER },
			]),
			streaming: true,
		});
		expect(shownText(back.container)).toContain(ANSWER);
	});

	it("关闭平滑流式显示后，到达的内容直接显示", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { smoothStreaming: false });
		const { container, deliver } = mountReply(store);
		deliver(reply("streaming", [{ type: "text", id: "tx-1", text: ANSWER }]), true);
		expect(shownText(container)).toContain(ANSWER);
	});
});
