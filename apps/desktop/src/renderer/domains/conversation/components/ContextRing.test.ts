// @vitest-environment jsdom

import { chatDisplayPreferencesAtom, chatMessagesAtom, DEFAULT_CHAT_DISPLAY_PREFERENCES } from "@shared/store/atoms";
import { FROSTED_SURFACE_CLASS } from "@tengen-agent/ui/utils";
import { getDefaultStore } from "jotai";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextRingModel } from "../hooks/useContextRingModel";
import type { ContextRingDetailsModel } from "../services/context-ring-details";
import { ContextRing } from "./ContextRing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const contextRingCapture = vi.hoisted(() => ({
	includeDetails: [] as boolean[],
	details: null as unknown,
	viewProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("../hooks/useContextRingModel", () => ({
	useContextRingModel: (includeDetails: boolean) => {
		contextRingCapture.includeDetails.push(includeDetails);
		return {
			percent: 25,
			percentLabel: "25%",
			offset: 10,
			color: "currentColor",
			isCompacting: false,
			tooltip: "Context 25% used",
			hint: { title: "Context", value: "25%", detail: "25k / 100k tokens", percent: 25 },
			details: includeDetails ? contextRingCapture.details : null,
		};
	},
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("@tengen-agent/theme-ui/chat/ContextRingView", () => ({
	ContextRingView: (props: Record<string, unknown>) => {
		contextRingCapture.viewProps.push(props);
		return createElement("span", { "data-testid": "context-ring-view" }, (props.label as string | null) ?? "");
	},
}));

vi.mock("@tengen-agent/theme-ui/chat/AgentAvatarView", () => ({
	AgentAvatarView: ({ name }: { name: string }) => createElement("span", { "data-testid": "agent-avatar" }, name),
}));

const model: ContextRingModel = {
	percent: 25,
	percentLabel: "25%",
	offset: 10,
	color: "currentColor",
	isCompacting: false,
	tooltip: "Context 25% used",
	hint: { title: "Context", value: "25%", detail: "25k / 100k tokens", percent: 25 },
	details: null,
};

describe("ContextRing", () => {
	beforeEach(() => {
		contextRingCapture.includeDetails = [];
		contextRingCapture.details = null;
		contextRingCapture.viewProps = [];
		getDefaultStore().set(chatDisplayPreferencesAtom, DEFAULT_CHAT_DISPLAY_PREFERENCES);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		getDefaultStore().set(chatMessagesAtom, []);
	});

	it("shows what the session has cost so far inside the popover, and nothing when no call was priced", async () => {
		const first = render();
		await toggle(first.container);
		expect(popover()?.textContent).not.toContain("contextRing.details.sessionCost");
		await first.unmount();

		getDefaultStore().set(chatMessagesAtom, [
			agentMessage("a1", [0.004, 0.0083]),
			agentMessage("a2", [1.5]),
		] as never);
		const second = render();
		await toggle(second.container);
		expect(popover()?.textContent).toContain("contextRing.details.sessionCost");
		expect(popover()?.textContent).toContain("$1.51");
		await second.unmount();
	});

	it("shows percentage next to the ring by default and hides it when showContextPercent is off", async () => {
		const { container, unmount } = render();
		expect(container.querySelector('[data-testid="context-ring-view"]')?.textContent).toBe("25%");

		await act(async () => {
			getDefaultStore().set(chatDisplayPreferencesAtom, { showContextPercent: false });
		});
		expect(container.querySelector('[data-testid="context-ring-view"]')?.textContent).toBe("");

		await unmount();
	});

	it("does not pass the hover hint card to ContextRingView and disables tooltip while open", async () => {
		const { container, unmount } = render({ ...model, details: details() });

		const initialProps = contextRingCapture.viewProps.at(-1);
		expect(initialProps?.hint).toBeUndefined();
		expect(initialProps?.onHintAction).toBeUndefined();
		expect(initialProps?.tooltipDisabled).toBe(false);

		await toggle(container);
		expect(contextRingCapture.viewProps.at(-1)?.tooltipDisabled).toBe(true);

		await unmount();
	});

	it("shows the readout and unavailable notice in a popover when composition details are absent", async () => {
		const { container, unmount } = render();

		expect(trigger(container).getAttribute("aria-label")).toBe("Context 25% used");
		expect(popover()).toBeNull();
		expect(contextRingCapture.includeDetails).toHaveLength(0);

		await toggle(container);

		expect(document.querySelector('[data-slot="dialog-stage"]')).toBeNull();
		expect(popover()?.textContent).toContain("25%");
		expect(popover()?.textContent).toContain("25k / 100k tokens");
		expect(popover()?.textContent).toContain("contextRing.details.unavailableAfterRestart");
		expect(contextRingCapture.includeDetails).toHaveLength(0);

		await unmount();
	});

	it("opens a frosted bottom-right popover with only the composition overview and toggles closed via the trigger", async () => {
		const { container, unmount } = render({ ...model, details: details() });
		await toggle(container);

		const panel = popover();
		expect(panel).not.toBeNull();
		expect(document.querySelector('[data-slot="dialog-stage"]')).toBeNull();
		expect(panel?.getAttribute("aria-label")).toBe("contextRing.details.stageTitle");
		for (const token of FROSTED_SURFACE_CLASS.split(/\s+/)) {
			expect(panel?.className).toContain(token);
		}

		// 两个分项占估算构成的 25% 与 75%，合计 100%。
		const widths = [...(panel?.querySelectorAll<HTMLElement>("button[aria-label^='group:']") ?? [])].map(
			(node) => node.style.width,
		);
		expect(widths).toEqual(["25%", "75%"]);

		const text = panel?.textContent ?? "";
		expect(text).toContain("25%");
		expect(text).toContain("25k / 100k tokens");
		expect(text).toContain("8");
		expect(text).toContain("24");
		expect(text).not.toContain("contextRing.details.description");
		expect(text).not.toContain("contextRing.details.actual");
		expect(text).not.toContain("openai/gpt-test");
		expect(document.querySelector('[aria-label="contextRing.details.close"]')).toBeNull();

		await toggle(container);
		expect(popover()).toBeNull();

		await unmount();
	});

	it("cross-highlights the matching bar segment and legend row on hover or focus", async () => {
		const { container, unmount } = render({ ...model, details: details() });
		try {
			await toggle(container);

			const panel = popover();
			const toolsSegment = panel?.querySelector<HTMLButtonElement>('button[aria-label="group:tools"]');
			const conversationSegment = panel?.querySelector<HTMLButtonElement>('button[aria-label="group:conversation"]');
			const legendRows = [...(panel?.querySelectorAll<HTMLButtonElement>("button:not([aria-label])") ?? [])];
			const toolsRow = legendRows.find((row) => row.textContent?.includes("group:tools"));
			const conversationRow = legendRows.find((row) => row.textContent?.includes("group:conversation"));
			if (!toolsSegment || !conversationSegment || !toolsRow || !conversationRow) {
				throw new Error("missing overview bar segments or legend rows");
			}

			// 初始无高亮，进入某分段时该段和对应列表行高亮、其余分段退暗。
			expect(toolsSegment.dataset.state).toBeUndefined();
			expect(conversationSegment.dataset.state).toBeUndefined();

			await act(async () => {
				toolsSegment.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
			});
			expect(toolsSegment.dataset.state).toBe("active");
			expect(conversationSegment.dataset.state).toBe("dimmed");
			expect(toolsRow.dataset.state).toBe("active");
			expect(conversationRow.dataset.state).toBeUndefined();

			// 移到另一条列表行时，上方分段同步切换高亮。
			await act(async () => {
				conversationRow.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
			});
			expect(toolsSegment.dataset.state).toBe("dimmed");
			expect(conversationSegment.dataset.state).toBe("active");
			expect(toolsRow.dataset.state).toBeUndefined();
			expect(conversationRow.dataset.state).toBe("active");

			// 指针移出列表容器后恢复默认态。
			await act(async () => {
				conversationRow.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: panel }));
			});
			expect(toolsSegment.dataset.state).toBeUndefined();
			expect(conversationSegment.dataset.state).toBeUndefined();
			expect(conversationRow.dataset.state).toBeUndefined();

			// 键盘聚焦与失焦同样驱动联动并恢复。
			await act(async () => {
				toolsSegment.focus();
			});
			expect(toolsSegment.dataset.state).toBe("active");
			expect(conversationSegment.dataset.state).toBe("dimmed");
			expect(toolsRow.dataset.state).toBe("active");

			await act(async () => {
				toolsSegment.blur();
			});
			expect(toolsSegment.dataset.state).toBeUndefined();
			expect(conversationSegment.dataset.state).toBeUndefined();
			expect(toolsRow.dataset.state).toBeUndefined();
		} finally {
			await unmount();
		}
	});

	it("opens the selected group as a second pane and returns to the overview", async () => {
		const { container, unmount } = render({ ...model, details: details() });
		await toggle(container);

		await act(async () => click(document.body, '[aria-label="group:tools"]'));

		expect(popover()?.textContent).toContain("tool:read");
		expect(popover()?.textContent).not.toContain("group:conversation");

		await act(async () => click(document.body, '[aria-label="contextRing.details.back"]'));

		expect(popover()?.textContent).toContain("group:conversation");
		expect(popover()?.textContent).not.toContain("tool:read");

		await unmount();
	});

	it("resets to the overview when the popover closes", async () => {
		const { container, unmount } = render({ ...model, details: details() });
		await toggle(container);
		await act(async () => click(document.body, '[aria-label="group:tools"]'));

		await toggle(container);
		expect(popover()).toBeNull();

		await toggle(container);
		expect(popover()?.textContent).toContain("group:conversation");
		expect(popover()?.textContent).not.toContain("tool:read");

		await unmount();
	});

	it("switches team member scopes inside the popover and resets active group drill-down", async () => {
		const leadModel: ContextRingModel = {
			...model,
			hint: { title: "Context", value: "25%", detail: "25k / 100k tokens", percent: 25 },
			details: details(),
		};
		const workerModel: ContextRingModel = {
			...model,
			percent: 60,
			percentLabel: "60%",
			hint: { title: "Context", value: "60%", detail: "60k / 100k tokens", percent: 60 },
			details: {
				...details(),
				groups: [
					{
						id: "instructions",
						title: "group:instructions",
						tokens: "60",
						share: "100.0%",
						tokenCount: 60,
						itemCount: 1,
						unknownCount: 0,
						sections: [],
					},
				],
			},
		};
		const { container, unmount } = renderElement(
			createElement(
				ContextRing.Root,
				{ model: leadModel },
				createElement(ContextRing.Trigger),
				createElement(
					ContextRing.Content,
					null,
					createElement(
						ContextRing.ScopeList,
						null,
						createElement(ContextRing.Scope, { id: "lead", label: "Lead", model: leadModel }),
						createElement(ContextRing.Scope, { id: "worker", label: "Worker", model: workerModel }),
					),
					createElement(ContextRing.Details),
				),
			),
		);

		await toggle(container);
		await act(async () => click(document.body, '[aria-label="group:tools"]'));
		expect(popover()?.textContent).toContain("tool:read");

		const workerButton = [...(popover()?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? [])].find(
			(button) => button.textContent?.includes("Worker"),
		);
		if (!workerButton) throw new Error("missing worker scope button");
		await act(async () => workerButton.click());

		expect(popover()?.textContent).toContain("60%");
		expect(popover()?.textContent).toContain("group:instructions");
		expect(popover()?.textContent).not.toContain("tool:read");

		await unmount();
	});
});

function popover(): HTMLElement | null {
	return document.querySelector<HTMLElement>('[data-slot="popover-content"]');
}

function trigger(container: HTMLElement): HTMLButtonElement {
	const button = container.querySelector<HTMLButtonElement>("button[aria-label]");
	if (!button) throw new Error("missing trigger");
	return button;
}

async function toggle(container: HTMLElement): Promise<void> {
	await act(async () => trigger(container).click());
}

function render(ringModel: ContextRingModel | null = model): { container: HTMLElement; unmount: () => Promise<void> } {
	return renderElement(createElement(ContextRing, { model: ringModel }));
}

function renderElement(element: ReactElement): { container: HTMLElement; unmount: () => Promise<void> } {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	act(() => {
		root.render(element);
	});
	return {
		container,
		unmount: async () => {
			await act(async () => root.unmount());
			container.remove();
		},
	};
}

function click(container: HTMLElement, selector: string): void {
	const target = container.querySelector<HTMLElement>(selector);
	if (!target) throw new Error(`missing element: ${selector}`);
	target.click();
}

function details(): ContextRingDetailsModel {
	return {
		phase: "completed",
		model: "openai/gpt-test",
		actualTokens: "32",
		windowLabel: "400",
		groups: [
			{
				id: "tools",
				title: "group:tools",
				tokens: "8",
				share: "25.0%",
				tokenCount: 10,
				itemCount: 1,
				unknownCount: 0,
				sections: [
					{
						id: "tool:read",
						title: "tool:read",
						metadata: "owner:runtime",
						tokens: "8",
						share: "25.0%",
						tokenCount: 10,
						itemCount: 1,
						unknownCount: 0,
					},
				],
			},
			{
				id: "conversation",
				title: "group:conversation",
				tokens: "24",
				share: "75.0%",
				tokenCount: 30,
				itemCount: 1,
				unknownCount: 0,
				sections: [],
			},
		],
	};
}

function agentMessage(id: string, costs: readonly number[]) {
	return { id, kind: "agent", usages: costs.map((total) => ({ cost: { total } })) };
}
