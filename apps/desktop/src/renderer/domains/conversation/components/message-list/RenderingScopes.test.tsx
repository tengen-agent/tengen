// @vitest-environment jsdom
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { createConversationAgentMessage } from "@shared/conversation";
import { RendererMarkdownScope } from "@shared/components/RendererMarkdownScope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAssistantMessageModel } from "../../hooks/useAssistantMessageModel";
import { useEffect, useMemo, useState } from "react";
import { ConversationExtensionRegistry, useConversationExtension } from "../../conversation-view/extensions";
import { SegmentRenderer } from "./MessageBlockSegments";
import { MessageExpansionScope, useExpansion } from "./expansionStore";

beforeEach(() =>
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	),
);
afterEach(() => vi.unstubAllGlobals());

describe("feed rendering boundaries", () => {
	it("keeps expansion through virtual unmounts, isolates siblings, and resets on feed changes", () => {
		function Toggle({ label }: { label: string }) {
			const [expanded, toggle] = useExpansion("same-key");
			return (
				<button type="button" onClick={toggle}>
					{label}: {expanded ? "open" : "closed"}
				</button>
			);
		}
		function Feeds({ show = true, scope = "a" }: { show?: boolean; scope?: string }) {
			return (
				<>
					<MessageExpansionScope scope={scope}>{show ? <Toggle label="A" /> : null}</MessageExpansionScope>
					<MessageExpansionScope scope="b">
						<Toggle label="B" />
					</MessageExpansionScope>
				</>
			);
		}
		const view = render(<Feeds />);
		fireEvent.click(screen.getByRole("button", { name: "A: closed" }));
		expect(screen.getByRole("button", { name: "B: closed" })).toBeTruthy();
		view.rerender(<Feeds show={false} />);
		view.rerender(<Feeds />);
		expect(screen.getByRole("button", { name: "A: open" })).toBeTruthy();
		view.rerender(<Feeds scope="new" />);
		expect(screen.getByRole("button", { name: "A: closed" })).toBeTruthy();
	});

	it("handles toggle clicks fired immediately after an async DOM commit before passive effects flush", async () => {
		function AsyncToggle() {
			const [expanded, toggle] = useExpansion("fold:async-msg", false);
			return (
				<div>
					<button type="button" aria-expanded={expanded} onClick={toggle}>
						{expanded ? "open" : "closed"}
					</button>
					{expanded ? <span>expanded-body</span> : null}
				</div>
			);
		}
		let triggerReady: (() => void) | undefined;
		function AsyncHost() {
			const [ready, setReady] = useState(false);
			useEffect(() => {
				triggerReady = () => setReady(true);
			}, []);
			return ready ? <AsyncToggle /> : <div>loading</div>;
		}
		render(<AsyncHost />);

		let sawExpandedBody = false;
		const clicked = new Promise<void>((resolve) => {
			const observer = new MutationObserver(() => {
				const button = screen.queryByRole("button", { name: "closed", expanded: false });
				if (!button) return;
				observer.disconnect();
				fireEvent.click(button);
				sawExpandedBody = screen.queryByText("expanded-body") !== null;
				resolve();
			});
			observer.observe(document.body, { childList: true, subtree: true });
		});

		setTimeout(() => triggerReady?.(), 0);
		await clicked;
		expect(sawExpandedBody).toBe(true);
	});

	it("replaces a block in the real segment recipe and restores the default when the extension is removed", () => {
		const block = { type: "text" as const, id: "text", text: "**Original**" };
		const environment = {
			theme: "light" as const,
			labels: { copy: "Copy", copied: "Copied" },
			getFileIconClass: () => "",
			onOpenFile: () => undefined,
			onOpenUrl: () => undefined,
		};
		const segment = { type: "single" as const, block };
		function ReplaceText() {
			useConversationExtension(
				useMemo(() => ({ id: "replace-text", renderBlock: { text: () => <aside>Replacement</aside> } }), []),
			);
			return null;
		}
		const view = render(
			<RendererMarkdownScope value={environment}>
				<ConversationExtensionRegistry>
					<SegmentRenderer segment={segment} />
					<ReplaceText />
				</ConversationExtensionRegistry>
			</RendererMarkdownScope>,
		);
		expect(screen.getByText("Replacement")).toBeTruthy();
		expect(screen.queryByText("Original")).toBeNull();
		view.rerender(
			<RendererMarkdownScope value={environment}>
				<ConversationExtensionRegistry>
					<SegmentRenderer segment={segment} />
				</ConversationExtensionRegistry>
			</RendererMarkdownScope>,
		);
		expect(screen.getByText("Original").tagName).toBe("STRONG");
		expect(block.text).toBe("**Original**");
	});

	it("keeps one titled thinking header from streaming to finished and remembers the user's toggle", () => {
		const live = { type: "thinking" as const, id: "thinking-a", text: "Checking the parser" };
		const finished = { ...live, text: "Checking the parser\n\nDone" };
		function Feed({ block, liveId, show = true }: { block: typeof live; liveId: string | null; show?: boolean }) {
			return (
				<MessageExpansionScope scope="feed">
					{show ? <SegmentRenderer segment={{ type: "single", block }} liveThinkingId={liveId} /> : null}
				</MessageExpansionScope>
			);
		}

		const view = render(<Feed block={live} liveId="thinking-a" />);
		const header = screen.getByRole("button");
		expect(header.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("Checking the parser")).toBeTruthy();

		view.rerender(<Feed block={finished} liveId={null} />);
		expect(screen.getByRole("button")).toBe(header);
		expect(header.getAttribute("aria-expanded")).toBe("false");

		fireEvent.click(header);
		view.rerender(<Feed block={finished} liveId={null} show={false} />);
		view.rerender(<Feed block={finished} liveId={null} />);
		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("Done")).toBeTruthy();
	});

	it("shows prediction only on a finished tail reply of a predicting conversation", () => {
		const input = {
			message: createConversationAgentMessage({ id: "assistant", text: "Done", blocks: [] }),
			expanded: true,
			exportMode: false,
			isStreaming: false,
			isTailMessage: true,
		};
		expect(renderHook(() => useAssistantMessageModel(input)).result.current.isPredicting).toBe(false);
		expect(renderHook(() => useAssistantMessageModel({ ...input, predicting: true })).result.current.isPredicting).toBe(
			true,
		);
		expect(
			renderHook(() => useAssistantMessageModel({ ...input, predicting: true, isTailMessage: false })).result.current
				.isPredicting,
		).toBe(false);
	});

	it("collapses team execution cards while keeping the leader's final summary visible", () => {
		const inspectBlock = {
			type: "tool_call" as const,
			toolCallId: "inspect",
			toolName: "read",
			args: {},
			status: "success" as const,
		};
		const delegateBlock = {
			type: "tool_call" as const,
			toolCallId: "delegate",
			toolName: "team_delegate_task",
			args: {},
			status: "success" as const,
		};
		const summaryBlock = { type: "text" as const, id: "summary", text: "负责人最终总结" };
		const message = {
			...createConversationAgentMessage({
				id: "leader-continuation",
				text: summaryBlock.text,
				blocks: [inspectBlock, delegateBlock, summaryBlock],
			}),
			toolCallPresentations: [{ toolCallId: delegateBlock.toolCallId, activities: [] }],
		};

		const model = renderHook(() =>
			useAssistantMessageModel({
				message,
				expanded: false,
				exportMode: false,
				isStreaming: false,
				isTailMessage: false,
			}),
		);

		expect(model.result.current.foldData?.processBlocks).toEqual([inspectBlock, delegateBlock]);
		expect(model.result.current.foldData?.answerBlocks).toEqual([summaryBlock]);
		expect(model.result.current.segments).toEqual([{ type: "single", block: summaryBlock }]);
		expect(model.result.current.processSegments).toHaveLength(2);
		expect(model.result.current.answerSegments).toEqual([{ type: "single", block: summaryBlock }]);
	});
});
