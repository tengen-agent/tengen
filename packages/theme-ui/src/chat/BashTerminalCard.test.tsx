import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BackgroundTasksTabPanelView } from "../activity/BackgroundTasksTabPanelView";
import { BashTerminal } from "./BashTerminalCard";

const LABELS = {
	metaDescription: "meta",
	executing: "Executing...",
	meta: "meta",
	outputTitle: "Output",
	outputErrorBadge: "Error",
	outputLiveBadge: "Live",
};

describe("BashTerminalCard ANSI rendering", () => {
	it("renders ANSI SGR color spans for streaming and completed output without exposing escape literals", () => {
		const colored =
			"\u001b[1m\u001b[46m RUN \u001b[49m\u001b[22m \u001b[36mv3.2.6\u001b[39m\n\u001b[32m✓ passed\u001b[39m";
		const markup = renderToStaticMarkup(
			<BashTerminal.Root
				command="bun run test"
				result={colored}
				status="success"
				headerLabel="Run"
				labels={LABELS}
			>
				<BashTerminal.Card>
					<BashTerminal.Result />
				</BashTerminal.Card>
			</BashTerminal.Root>,
		);

		expect(markup).toContain(" RUN ");
		expect(markup).toContain("✓ passed");
		expect(markup).toContain("--term-cyan");
		expect(markup).toContain("--term-green");
		expect(markup).not.toContain("[46m");
		expect(markup).not.toContain("[32m");
	});

	it("counts collapse thresholds by visible characters instead of ANSI escape length", () => {
		const shortVisibleWithManyCodes = Array.from(
			{ length: 20 },
			(_, index) => `\u001b[38;2;10;20;30m${index}\u001b[39m`,
		).join(" ");
		// 原始字符串长度远超 400 字符，但可见文本不到 80 字符，不应触发长输出折叠。
		expect(shortVisibleWithManyCodes.length).toBeGreaterThan(400);

		const markup = renderToStaticMarkup(
			<BashTerminal.Root
				command="echo colors"
				result={shortVisibleWithManyCodes}
				status="success"
				headerLabel="Run"
				labels={LABELS}
			>
				<BashTerminal.Card>
					<BashTerminal.Result />
				</BashTerminal.Card>
			</BashTerminal.Root>,
		);

		expect(markup).not.toContain("Show full output");
		expect(markup).toContain(">19<");
	});

	it("renders ANSI terminal colors in background task tail panels", () => {
		const markup = renderToStaticMarkup(
			<BackgroundTasksTabPanelView
				items={[
					{
						id: "b1",
						command: "vite",
						status: "running",
						startedAt: 1_700_000_000_000,
						tail: "\u001b[32mready in 120ms\u001b[39m",
					},
				]}
				emptyLabel="No tasks"
				stopLabel="Stop"
				clearFinishedLabel="Clear"
				statusLabels={{
					running: "Running",
					completed: "Completed",
					failed: "Failed",
					killed: "Killed",
					queued: "Queued",
					pending: "Pending",
					interrupted: "Interrupted",
					working: "Working",
					input_required: "Input",
					cancelled: "Cancelled",
				}}
				onStop={() => undefined}
				onClearFinished={() => undefined}
			/>,
		);

		expect(markup).toContain("ready in 120ms");
		expect(markup).toContain("--term-green");
		expect(markup).not.toContain("[32m");
	});
});
