// @vitest-environment jsdom
import {
	AssistantMessage,
	type AssistantMessageFoldLabels,
} from "@tengen-agent/theme-ui/chat";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const labels: AssistantMessageFoldLabels = {
	streamingFold: (elapsed) => `streaming ${elapsed}`,
	waitingFold: (elapsed) => `waited ${elapsed}`,
	expandFold: (count) => `expand ${count}`,
	collapseFold: (count) => `collapse ${count}`,
};

describe("AssistantMessage primitives", () => {
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
	});

	it("keeps the waiting fold as an independently mountable capability", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(66_000));
		render(
			<AssistantMessage.Fold
				state="streaming"
				count={0}
				expanded
				startedAt={1_000}
				waitingForFirstActivity
				onToggle={vi.fn()}
				labels={labels}
			/>,
		);
		expect(screen.getByText("waited 65")).toBeTruthy();
	});

	it("exposes the complete fold toggle without owning the message layout", async () => {
		const onToggle = vi.fn();
		render(
			<AssistantMessage.Fold
				state="complete"
				count={3}
				expanded={false}
				onToggle={onToggle}
				labels={labels}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "expand 3" }));
		expect(onToggle).toHaveBeenCalledOnce();
	});

	it("renders streaming fold with spinning refresh indicator", () => {
		const { container } = render(
			<AssistantMessage.Fold
				state="streaming"
				count={2}
				expanded
				startedAt={Date.now() - 5_000}
				onToggle={vi.fn()}
				labels={labels}
			/>,
		);
		expect(container.querySelector(".icon-\\[solar--refresh-linear\\].animate-spin")).toBeTruthy();
		expect(container.querySelector(".icon-\\[solar--stars-minimalistic-linear\\]")).toBeNull();
	});

	it("renders complete fold with green circle-check, icon+count metrics, and error chip without warning icon", () => {
		const { container } = render(
			<AssistantMessage.Fold
				state="complete"
				count={3}
				expanded={false}
				hasError
				metrics={[
					{ kind: "duration", icon: "icon-[solar--clock-circle-linear]", value: "1分 33秒", label: "1分 33秒" },
					{ kind: "tool", icon: "icon-[mdi--wrench-outline]", value: "54", label: "54 个工具" },
					{ kind: "shell", icon: "icon-[solar--programming-linear]", value: "2", label: "2 条命令" },
					{ kind: "thinking", icon: "icon-[solar--lightbulb-bolt-linear]", value: "3", label: "含思考" },
				]}
				chips={[{ kind: "error", label: "1 项异常" }]}
				onToggle={vi.fn()}
				labels={{
					...labels,
					expandFold: () => "运行完成",
				}}
			/>,
		);
		const button = screen.getByRole("button", { name: /运行完成/ });
		expect(button.querySelector(".icon-\\[solar--check-circle-linear\\].text-emerald-400")).toBeTruthy();
		expect(button.querySelector(".icon-\\[solar--danger-circle-linear\\]")).toBeNull();
		expect(button.querySelector(".icon-\\[solar--stars-minimalistic-linear\\]")).toBeNull();
		expect(button.querySelector(".icon-\\[mdi--wrench-outline\\]")).toBeTruthy();
		expect(button.querySelector(".icon-\\[solar--programming-linear\\]")).toBeTruthy();
		expect(button.querySelector(".icon-\\[solar--lightbulb-bolt-linear\\]")).toBeTruthy();
		expect(screen.getByLabelText("54 个工具").textContent).toBe("54");
		expect(screen.getByLabelText("2 条命令").textContent).toBe("2");
		expect(screen.getByLabelText("含思考").textContent).toBe("3");
		expect(screen.getByText("1 项异常")).toBeTruthy();
		expect(container.querySelector(".h-px")).toBeTruthy();
	});

	it("renders process container with children and subtle bottom divider", () => {
		const { container } = render(
			<AssistantMessage.ProcessContainer completedLabel="完成">
				<div data-testid="step-item">Step 1</div>
			</AssistantMessage.ProcessContainer>,
		);
		expect(screen.getByTestId("step-item")).toBeTruthy();
		expect(container.firstElementChild?.className).toContain("border-b");
	});
});
