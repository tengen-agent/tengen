// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import type { Usage } from "@tengen/ai";
import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, Fragment, type ReactNode, useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageListModel } from "../components/message-list/types";
import { bindHistoryRow, registerHistoryPlaceholder } from "../services/history-window-view";
import { ConversationExtensionRegistry } from "./extensions";
import { ConversationFooter, ConversationMessages, ConversationScrollToBottom, ConversationTimelineRail } from "./parts";
import { ConversationViewportFrame } from "./viewport-frame";

/** The default composition the old MessageListView rendered, driven by a prepared model. */
function MessageListView({
	model,
	children,
	deferredContentReady,
	sessionId = null,
}: {
	model: MessageListModel;
	children?: ReactNode;
	deferredContentReady: boolean;
	sessionId?: string | null;
}) {
	return (
		<ConversationExtensionRegistry>
			<ConversationViewportFrame
				model={{
					...model,
					feedKey: sessionId ?? null,
					deferredContentReady,
				}}
			>
				<ConversationMessages />
				<ConversationFooter>{children}</ConversationFooter>
				<ConversationTimelineRail />
				<ConversationScrollToBottom />
			</ConversationViewportFrame>
		</ConversationExtensionRegistry>
	);
}

const captured = vi.hoisted(() => ({
	virtuosoProps: undefined as Record<string, unknown> | undefined,
	messageItemProps: [] as Array<Record<string, unknown>>,
	virtualListMounts: 0,
	virtualListUnmounts: 0,
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("react-virtuoso", () => ({
	Virtuoso: (props: Record<string, unknown>) => {
		captured.virtuosoProps = props;
		const data = props.data as Array<{ id: string }>;
		const itemContent = props.itemContent as (index: number, message: { id: string }) => JSX.Element;
		return (
			<div>
				{data.map((message, index) => (
					<Fragment key={message.id}>{itemContent(index, message)}</Fragment>
				))}
			</div>
		);
	},
}));

vi.mock("@tengen-agent/theme-ui/chat/MessageFeedView", () => ({
	MessageFeed: {
		Root: ({ children }: { children: ReactNode }) => <>{children}</>,
		VirtualList: (props: Record<string, unknown>) => {
			useEffect(() => {
				captured.virtualListMounts++;
				return () => {
					captured.virtualListUnmounts++;
				};
			}, []);
			captured.virtuosoProps = props;
			const data = props.items as Array<{ id: string; renderKey?: string }>;
			const getKey = props.getKey as (message: { id: string; renderKey?: string }) => string;
			const children = Array.isArray(props.children) ? props.children : [props.children];
			const itemContent = children.find((child) => typeof child === "function") as (
				message: { id: string; renderKey?: string },
				index: number,
			) => JSX.Element;
			return (
				<div>
					{data.map((message, index) => (
						<Fragment key={getKey(message)}>{itemContent(message, index)}</Fragment>
					))}
					{children.filter((child) => typeof child !== "function") as ReactNode[]}
				</div>
			);
		},
		Footer: ({ children }: { children: ReactNode }) => <>{children}</>,
	},
	MessageFeedLayout: {
		Frame: ({ children }: { children: ReactNode }) => <>{children}</>,
		Viewport: ({ children }: { children: ReactNode }) => <>{children}</>,
		Virtualizer: ({ children }: { children: ReactNode }) => <>{children}</>,
		List: () => null,
		LeftRail: ({ children }: { children: ReactNode }) => (
			<div className="pointer-events-none absolute top-1/2 left-3 z-20 -translate-y-1/2 @max-[52rem]:hidden">
				{children}
			</div>
		),
		RailContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	},
	MessageSelectionContextMenuView: () => null,
}));

vi.mock("../hooks/useMessageSelectionContextMenu", () => ({
	useMessageSelectionContextMenu: () => ({
		containerRef: { current: null },
		contextMenu: null,
		onContextMenuCapture: vi.fn(),
	}),
}));

vi.mock("../components/message-list/MessageItem", () => ({
	ModelSwitchBoundary: ({ from, to }: { from: string; to: string }) => <div>{`${from} → ${to}`}</div>,
}));
vi.mock("./defaults", async () => {
	const { useContext } = await import("react");
	const { useMessageRow } = await import("./message-scope");
	const { ConversationUsagesContext } = await import("./usages");
	function Row() {
		const row = useMessageRow();
		const sessionUsages = useContext(ConversationUsagesContext);
		captured.messageItemProps.push({ ...row, sessionUsages });
		return <div data-testid="full-message">{row.message.id}</div>;
	}
	return { DefaultUserMessage: Row, DefaultAgentMessage: Row, DefaultEventMessage: Row };
});
vi.mock("../components/message-list/MessageTimeline", () => ({
	MessageTimeline: ({ onNavigate }: { onNavigate: (index: number) => void }) => (
		<button type="button" onClick={() => onNavigate(3)}>
			message timeline
		</button>
	),
}));

function props(
	deferredContentReady: boolean,
	isStreaming = false,
	showScrollToBottom = false,
): ComponentProps<typeof MessageListView> {
	const scrollToMessage = vi.fn();
	const scrollToBottom = vi.fn();
	return {
		model: {
			isStreaming,
			messages: [createConversationAgentMessage({ id: "message-1", text: "full content", blocks: [] })],
			modelSwitchLabels: new Map(),
			scroll: {
				virtuosoRef: { current: null },
				scrollerRef: vi.fn(),
				onAtBottomChange: vi.fn(),
				onTotalListHeightChange: vi.fn(),
				scrollToBottom,
				scrollToMessage,
				showScrollToBottom,
				followOutput: "auto",
				initialTopMostItemIndex: 0,
			} as never,
			tailMessageId: "message-1",
			participantsById: new Map(),
			participants: [],
		},
		sessionId: "/sessions/a.jsonl",
		deferredContentReady,
	};
}

describe("MessageListView virtualization", () => {
	beforeEach(() => {
		cleanup();
		captured.virtuosoProps = undefined;
		captured.messageItemProps = [];
		captured.virtualListMounts = 0;
		captured.virtualListUnmounts = 0;
	});

	it("非关键内容就绪不会在滚动期间改写虚拟列表布局参数", () => {
		const initial = props(false);
		const { rerender } = render(<MessageListView {...initial} />);

		expect(screen.getByTestId("full-message").textContent).toBe("message-1");
		expect(captured.virtuosoProps?.overscan).toBe(0);
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });
		expect(captured.virtuosoProps?.heightEstimates).toEqual([expect.any(Number)]);
		expect(captured.virtuosoProps?.defaultItemHeight).toBeUndefined();
		expect(captured.virtuosoProps?.itemSize).toEqual(expect.any(Function));
		expect(captured.virtuosoProps?.followOutput).toBe("auto");
		expect(captured.virtuosoProps?.initialTopMostItemIndex).toBe(0);
		expect(captured.virtuosoProps?.totalListHeightChanged).toEqual(expect.any(Function));
		// 普通滚动始终保留真实消息；不能让 Virtuoso 用空白占位替换整屏内容。
		expect(captured.virtuosoProps?.scrollSeekConfiguration).toBeUndefined();
		expect(screen.queryByRole("button", { name: "message timeline" })).toBeNull();

		rerender(<MessageListView {...props(true)} />);

		expect(captured.virtuosoProps?.overscan).toBe(0);
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });
		expect(captured.virtuosoProps?.scrollSeekConfiguration).toBeUndefined();
		expect(screen.queryByRole("button", { name: "message timeline" })).not.toBeNull();
	});

	it("按全局行号双向请求窗口，未加载行只有定位点，补页时不重挂相邻消息", () => {
		const state = props(false);
		const requested: number[][] = [];
		const request = (start: number, end: number) => requested.push([start, end]);
		const first = createConversationUserMessage({ id: "row-0", entryId: "entry-0", text: "preview" });
		const middle = createConversationAgentMessage({ id: "row-1", text: "answer", blocks: [] });
		const last = createConversationUserMessage({ id: "row-2", text: "end" });
		registerHistoryPlaceholder(first, 176, request);
		bindHistoryRow(middle, request);
		state.model.messages = [first, middle, last];
		state.model.modelSwitchLabels = new Map([[first.id, { from: "A", to: "B" }]]);
		const { container, rerender } = render(<MessageListView {...state} />);
		const placeholder = container.querySelector<HTMLElement>('[data-entry-id="entry-0"]');
		expect(placeholder?.style.height).toBe("176px");
		expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
		expect(placeholder?.querySelector("button, a, [tabindex]")).toBeNull();
		expect(screen.queryByText("A → B")).toBeNull();
		expect(screen.queryByText("row-0")).toBeNull();
		const neighbor = screen.getByText("row-1");
		expect(requested).toEqual([]);
		const report = captured.virtuosoProps?.itemsRendered as (
			rows: { index: number; offset: number; size: number }[],
		) => void;
		const rows = [0, 1, 2].map((index) => ({ index, offset: index * 176, size: 176 }));
		report([]);
		report(rows.slice(1));
		report(rows.slice(0, 2));
		expect(requested).toEqual([[1, 2], [0, 1]]);
		state.model.messages = [{ ...first, text: "complete" }, middle, last];
		rerender(<MessageListView {...state} />);
		expect(screen.getByText("row-1")).toBe(neighbor);
		expect(screen.getByText("row-0").closest("[data-entry-id]")?.getAttribute("data-entry-id")).toBe("entry-0");
		expect(screen.getByText("A → B")).toBeTruthy();
	});

	it.each([false, true])("补页只校正虚拟列表尚未处理的偏移，新的滚动输入优先：%s", (interrupted) => {
		vi.useFakeTimers();
		try {
			const state = props(false);
			const scroller = document.createElement("div");
			scroller.dataset.virtuosoScroller = "true";
			scroller.scrollTop = 1000;
			Object.defineProperty(scroller, "scrollHeight", { value: 5000 });
			scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
			const row = document.createElement("div");
			row.dataset.index = row.dataset.itemIndex = "1";
			let rowTop = 80;
			row.getBoundingClientRect = () => new DOMRect(0, rowTop, 600, 100);
			scroller.append(row);
			state.model.scroll = { ...state.model.scroll, scrollerElement: scroller };
			const first = createConversationUserMessage({ id: "question", text: "pending" });
			const visible = state.model.messages[0];
			registerHistoryPlaceholder(first, 120, () => undefined);
			state.model.messages = [first, visible];
			const { rerender, unmount } = render(<MessageListView {...state} />);
			const report = captured.virtuosoProps?.itemsRendered as (items: { index: number }[]) => void;
			report([{ index: 0 }, { index: 1 }]);
			state.model.messages = [{ ...first, text: "complete" }, visible];
			rerender(<MessageListView {...state} />);
			act(() => {
				vi.advanceTimersToNextFrame();
			});
			// 虚拟列表已补偿了 40px，还剩 24px。
			scroller.scrollTop += 40;
			rowTop += 24;
			if (interrupted) scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -50 }));
			act(() => {
				vi.advanceTimersToNextFrame();
			});
			expect(scroller.scrollTop).toBe(interrupted ? 1040 : 1064);
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});

	it("缓存消息实测高度供同一会话后续渲染复用", () => {
		const viewProps = props(true);
		const { rerender } = render(<MessageListView {...viewProps} />);
		const itemSize = captured.virtuosoProps?.itemSize as (
			element: HTMLElement,
			field: "offsetHeight" | "offsetWidth",
		) => number;
		const element = document.createElement("div");
		element.dataset.index = "0";
		Object.defineProperty(element, "offsetHeight", { configurable: true, value: 460 });

		expect(itemSize(element, "offsetHeight")).toBe(460);

		rerender(<MessageListView {...props(true)} />);
		expect(captured.virtuosoProps?.heightEstimates).toEqual([460]);
	});

	it("真实会话切换会重建高度树，临时会话解析为持久路径时保持当前列表", () => {
		const pending = props(true);
		pending.sessionId = null;
		const { rerender } = render(<MessageListView {...pending} />);
		expect(captured.virtualListMounts).toBe(1);

		const resolved = props(true);
		rerender(<MessageListView {...resolved} />);
		expect(captured.virtualListMounts).toBe(1);
		expect(captured.virtualListUnmounts).toBe(0);

		const switched = props(true);
		switched.sessionId = "/sessions/b.jsonl";
		switched.model.messages = [
			createConversationAgentMessage({ id: "message-b", text: "other conversation", blocks: [] }),
		];
		rerender(<MessageListView {...switched} />);

		expect(captured.virtualListMounts).toBe(2);
		expect(captured.virtualListUnmounts).toBe(1);
	});

	it("恢复已测量位置时立即启用历史缓冲且不启用尾随", () => {
		const restoreStateFrom = { scrollTop: 320, ranges: [] };
		const initialBase = props(false);
		const initial = {
			...initialBase,
			model: {
				...initialBase.model,
				scroll: {
					...initialBase.model.scroll,
					followOutput: false,
					restoreStateFrom,
					initialTopMostItemIndex: undefined,
				},
			},
		};
		const { rerender } = render(<MessageListView {...initial} />);

		expect(screen.getByTestId("full-message").textContent).toBe("message-1");
		expect(captured.virtuosoProps?.followOutput).toBe(false);
		expect(captured.virtuosoProps?.restoreStateFrom).toEqual({ scrollTop: 320, ranges: [] });
		expect(captured.virtuosoProps?.initialTopMostItemIndex).toBeUndefined();
		expect(captured.virtuosoProps?.overscan).toBe(0);
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });

		const expandedBase = props(true);
		const expanded = {
			...expandedBase,
			model: {
				...expandedBase.model,
				scroll: {
					...expandedBase.model.scroll,
					followOutput: false,
					restoreStateFrom,
					initialTopMostItemIndex: undefined,
				},
			},
		};
		rerender(<MessageListView {...expanded} />);

		expect(captured.virtuosoProps?.initialTopMostItemIndex).toBeUndefined();
		expect(captured.virtuosoProps?.overscan).toBe(0);
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });
	});

	it("消息从乐观状态规范化为持久化状态时保留可见 DOM 行", () => {
		const initial = props(true, true);
		initial.model.messages = [
			{
				...createConversationAgentMessage({ id: "waiting-message", text: "", blocks: [] }),
				renderKey: "team:agent-turn:leader:request",
			},
		];
		const { rerender } = render(<MessageListView {...initial} />);
		const visibleRow = screen.getByTestId("full-message");

		const persisted = props(true);
		persisted.model.messages = [
			{
				...createConversationAgentMessage({ id: "persisted-message", text: "done", blocks: [] }),
				renderKey: "team:agent-turn:leader:request",
			},
		];
		rerender(<MessageListView {...persisted} />);

		expect(screen.getByTestId("full-message")).toBe(visibleRow);
		expect(visibleRow.textContent).toBe("persisted-message");
	});

	it("空会话保留固定布局参数并提供空高度表", () => {
		const viewProps = props(false);
		viewProps.model.messages = [];
		render(<MessageListView {...viewProps} />);

		expect(captured.virtuosoProps?.overscan).toBe(0);
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });
		expect(captured.virtuosoProps?.heightEstimates).toEqual([]);
	});

	it("流式回复期间沿用同一套固定渲染窗口", () => {
		render(<MessageListView {...props(true, true)} />);

		expect(captured.virtuosoProps?.increaseViewportBy).toEqual({ top: 320, bottom: 80 });
		expect(captured.virtuosoProps?.minOverscanItemCount).toBeUndefined();
	});

	it("在切换模型的用户消息前显示来源和目标模型", () => {
		const viewProps = props(true);
		viewProps.model.messages = [
			createConversationUserMessage({ id: "u1", text: "first", model: { provider: "openai", id: "gpt-4" } }),
			createConversationUserMessage({ id: "u2", text: "second", model: { provider: "openai", id: "gpt-5" } }),
		];
		viewProps.model.modelSwitchLabels = new Map([["u2", { from: "GPT-4", to: "GPT-5" }]]);
		render(<MessageListView {...viewProps} />);
		expect(screen.getByText("GPT-4 → GPT-5")).toBeTruthy();
	});

	it("把时间线的消息索引交给统一滚动模型", async () => {
		const viewProps = props(true);
		render(<MessageListView {...viewProps} />);

		await userEvent.click(screen.getByRole("button", { name: "message timeline" }));

		expect(viewProps.model.scroll.scrollToMessage).toHaveBeenCalledWith(3);
		expect(captured.virtuosoProps?.itemsRendered).toEqual(expect.any(Function));
	});

	it("离底部超过阈值时在输入区上方提供回到底部按钮", async () => {
		const viewProps = props(true, false, true);
		render(<MessageListView {...viewProps} />);

		const button = screen.getByRole("button", { name: "messageList.scrollToBottom" });
		expect(button.className).toContain("bottom-3");
		expect(button.className).toContain("left-1/2");
		expect(button.querySelector("[aria-hidden='true']")?.className).toContain("solar--arrow-down-linear");

		await userEvent.click(button);
		expect(viewProps.model.scroll.scrollToBottom).toHaveBeenCalledOnce();
	});

	it("接近会话底部时不显示回到底部按钮", () => {
		render(<MessageListView {...props(true)} />);

		expect(screen.queryByRole("button", { name: "messageList.scrollToBottom" })).toBeNull();
	});

	it("把提问目录悬浮在会话区域左侧，不占消息列宽度", () => {
		render(<MessageListView {...props(true)} />);
		const trigger = screen.getByRole("button", { name: "message timeline" });
		const host = trigger.closest(".absolute");
		expect(host?.className).toContain("left-3");
		expect(host?.className).not.toMatch(/\bright-/);
	});

	it("窄屏隐藏提问目录，避免压住右对齐气泡", () => {
		render(<MessageListView {...props(true)} />);
		const host = screen.getByRole("button", { name: "message timeline" }).closest(".absolute");
		expect(host?.className).toContain("@max-[52rem]:hidden");
	});

	it("把所有历史助手消息的 usage 汇总后传给 Token 面板", () => {
		const firstUsage = usage({ input: 20, output: 10 });
		const secondUsage = usage({ input: 100, output: 70 });
		const viewProps = props(true);
		viewProps.model.messages = [
			createConversationAgentMessage({ id: "message-1", text: "first", blocks: [], usages: [firstUsage] }),
			createConversationAgentMessage({ id: "message-2", text: "second", blocks: [], usages: [secondUsage] }),
		];

		render(<MessageListView {...viewProps} />);

		expect(captured.messageItemProps).toHaveLength(2);
		expect(captured.messageItemProps[0].sessionUsages).toEqual([firstUsage, secondUsage]);
		expect(captured.messageItemProps[1].sessionUsages).toEqual([firstUsage, secondUsage]);
	});
});

function usage(overrides: Pick<Usage, "input" | "output">): Usage {
	return {
		input: overrides.input,
		output: overrides.output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: overrides.input + overrides.output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

vi.mock("@tengen-agent/theme-ui/chat/MessageFeedLayoutView", () => import("@tengen-agent/theme-ui/chat/MessageFeedView"));
