// @vitest-environment jsdom

import { chatDisplayPreferencesAtom } from "@shared/store/atoms";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BashTerminalCard, resolveBashOutputState } from "./BashTerminalCard";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			const table: Record<string, string> = {
				"bashTerminalCard.copyCommand": "复制命令",
				"bashTerminalCard.copyOutput": "复制输出",
				"bashTerminalCard.executing": "正在执行…",
				"bashTerminalCard.outputTitle": "输出",
				"bashTerminalCard.outputErrorBadge": "错误",
				"bashTerminalCard.outputLiveBadge": "实时",
				"bashTerminalCard.collapseCommand": "收起命令",
				"bashTerminalCard.collapseOutput": "收起输出",
				"bashTerminalCard.expand": "展开",
				"bashTerminalCard.collapse": "收起",
				"bashTerminalCard.metaDescription": "本地元数据",
				"bashTerminalCard.statusCompleted": "已完成",
				"bashTerminalCard.statusKilled": "已终止",
				"bashTerminalCard.statusFailed": "执行失败",
				"copyButton.label": "复制",
				"copyButton.copied": "已复制",
			};
			if (key === "bashTerminalCard.linesCount") return `${values?.count} 行`;
			if (key === "bashTerminalCard.expandCommand") return `展开完整命令（共 ${values?.count} 行）`;
			if (key === "bashTerminalCard.expandOutput") return `展开全部输出（共 ${values?.count} 行）`;
			if (key === "bashTerminalCard.backgroundRunning") return `后台任务 ${values?.id} 运行中…`;
			if (key === "bashTerminalCard.backgroundFinished") return `后台任务 ${values?.id} ${values?.status}`;
			return table[key] ?? key;
		},
	}),
}));

vi.mock("./shared/parse-tool", () => ({
	BACKGROUND_HANDOFF_RE:
		/(?:^|\n)(?:Command running in background with task ID:|Command still running after \d+s; auto-promoted to background task )/,
	bashHeaderLabel: (_status: string, cmd: string, mode = "foreground") =>
		mode === "background"
			? `启动后台任务: ${cmd.split("\n")[0]}`
			: mode === "promoted"
				? `后台任务: ${cmd.split("\n")[0]}`
				: `执行命令: ${cmd.split("\n")[0]}`,
}));

const writeText = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
	writeText.mockClear();
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText },
	});
});

afterEach(cleanup);

describe("BashTerminalCard 双复制按钮与防刷屏折叠", () => {
	it("拆分「复制命令」和「复制输出」两个独立按钮，分别复制对应文本", async () => {
		const store = createStore();
		render(
			<Provider store={store}>
				<BashTerminalCard
					command="echo hello"
					result={"line 1\nline 2"}
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={120}
					phases={undefined}
				/>
			</Provider>,
		);

		const copyCmdButton = screen.getByRole("button", { name: "复制命令" });
		const copyOutButton = screen.getByRole("button", { name: "复制输出" });
		// 短输出直接完整展示，不再挂冗余的展开/收起按钮。
		expect(screen.queryByRole("button", { name: /展开|收起/ })).toBeNull();

		await userEvent.click(copyCmdButton);
		expect(writeText).toHaveBeenLastCalledWith("echo hello");

		await userEvent.click(copyOutButton);
		expect(writeText).toHaveBeenLastCalledWith("line 1\nline 2");
	});

	it("长命令与长输出只保留底部唯一展开/收起按钮，不在标题栏重复渲染", async () => {
		const store = createStore();
		const longCommand = ["line1", "line2", "line3", "line4", "line5"].join("\n");
		const longOutput = Array.from({ length: 12 }, (_, index) => `output-${index + 1}`).join("\n");

		render(
			<Provider store={store}>
				<BashTerminalCard
					command={longCommand}
					result={longOutput}
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={450}
					phases={undefined}
				/>
			</Provider>,
		);

		// 默认处于折叠态：长命令和长输出的末尾行不会刷屏，且输出区仅有唯一一个展开按钮。
		expect(screen.queryByText(/line5/)).toBeNull();
		expect(screen.queryByText(/output-12/)).toBeNull();
		expect(screen.queryByRole("button", { name: "展开" })).toBeNull();
		expect(screen.getAllByRole("button", { name: /展开全部输出/ })).toHaveLength(1);

		await userEvent.click(screen.getByRole("button", { name: "展开完整命令（共 5 行）" }));
		expect(screen.getByText(/line5/)).toBeTruthy();

		await userEvent.click(screen.getByRole("button", { name: "展开全部输出（共 12 行）" }));
		expect(screen.getByText(/output-12/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "收起" })).toBeNull();
		expect(screen.getAllByRole("button", { name: "收起输出" })).toHaveLength(1);

		await userEvent.click(screen.getByRole("button", { name: "收起输出" }));
		expect(screen.queryByText(/output-12/)).toBeNull();
	});

	it("失败命令的长输出默认聚焦尾部报错行", () => {
		const store = createStore();
		const errorOutput = [
			"step 1",
			"step 2",
			"step 3",
			"step 4",
			"step 5",
			"step 6",
			"Traceback: fatal error at line 99",
		].join("\n");

		render(
			<Provider store={store}>
				<BashTerminalCard
					command="python fail.py"
					result={errorOutput}
					status="error"
					isError
					startedAt={1_700_000_000_000}
					durationMs={200}
					phases={undefined}
				/>
			</Provider>,
		);

		expect(screen.getByText("错误")).toBeTruthy();
		expect(screen.getByText(/Traceback: fatal error at line 99/)).toBeTruthy();
		expect(screen.queryByText(/^step 1$/m)).toBeNull();
	});

	it("关闭「自动折叠长命令输出」偏好后，长命令和长输出默认完整展开", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { autoCollapseLongCommandOutput: false });
		const longOutput = Array.from({ length: 10 }, (_, index) => `row-${index + 1}`).join("\n");

		render(
			<Provider store={store}>
				<BashTerminalCard
					command={"a\nb\nc\nd"}
					result={longOutput}
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={100}
					phases={undefined}
				/>
			</Provider>,
		);

		expect(screen.getByText(/row-10/)).toBeTruthy();
	});

	it("同步完成的普通命令即使存在同 toolCallId 的已完成后台快照，也不重复渲染第二份滚动输出", () => {
		const store = createStore();
		const fullOutput = Array.from({ length: 20 }, (_, index) => `M file-${index + 1}.ts`).join("\n");

		render(
			<Provider store={store}>
				<BashTerminalCard
					command="git status --short --branch"
					result={fullOutput}
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={185}
					phases={undefined}
					backgroundTask={{ id: "b1", status: "completed", exitCode: 0, tail: fullOutput }}
				/>
			</Provider>,
		);

		// 只渲染单一缩略预览区，下方不再重复出现完整滚动 tail 和「后台任务已完成」。
		expect(screen.queryByText(/M file-20\.ts/)).toBeNull();
		expect(screen.queryByText(/后台任务 b1/)).toBeNull();
		expect(screen.getAllByRole("button", { name: "展开全部输出（共 20 行）" })).toHaveLength(1);
	});

	it("真正转入后台的任务在结束后将输出收敛到唯一输出区，底部仅保留单行后台状态栏", async () => {
		const store = createStore();
		const realTail = Array.from({ length: 10 }, (_, index) => `build line ${index + 1}`).join("\n");

		render(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run build"
					result="Command running in background with task ID: b2\nOutput file: /tmp/b2.log"
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={1200}
					phases={undefined}
					runInBackground
					backgroundTask={{ id: "b2", status: "completed", exitCode: 0, tail: realTail }}
				/>
			</Provider>,
		);

		expect(screen.queryByText(/Command running in background/)).toBeNull();
		expect(screen.getByText("后台任务 b2 已完成 (exit 0)")).toBeTruthy();
		expect(screen.queryByText(/build line 10/)).toBeNull();

		await userEvent.click(screen.getByRole("button", { name: "展开全部输出（共 10 行）" }));
		expect(screen.getByText(/build line 10/)).toBeTruthy();

		await userEvent.click(screen.getByRole("button", { name: "复制输出" }));
		expect(writeText).toHaveBeenLastCalledWith(realTail);
	});

	it("运行中的后台任务只展示单一实时尾日志与运行状态栏，不重复显示交接提示", () => {
		const runningState = resolveBashOutputState({
			result: "Command still running after 30s; auto-promoted to background task b3.",
			status: "success",
			backgroundTask: { id: "b3", status: "running", tail: "compiling..." },
		});
		expect(runningState).toEqual({
			displayResult: undefined,
			liveStreamingOutput: undefined,
			showBackgroundStatus: true,
			backgroundTail: "compiling...",
		});
	});

	it("执行中的命令在收到 streamingOutput 后实时展示输出与复制按钮，并在完成后无缝切换为终态折叠视图", async () => {
		const store = createStore();
		const { rerender } = render(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput={undefined}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);

		// 尚无增量输出时，仅显示执行状态条，不出现空输出区。
		expect(screen.getByText("正在执行…")).toBeTruthy();
		expect(screen.queryByText("实时")).toBeNull();

		// 收到实时输出后：展示实时输出、行数、实时徽章与复制按钮，并继续保留「正在执行…」。
		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput={"compiling...\nrunning suite 1"}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);

		expect(screen.getByText("实时")).toBeTruthy();
		expect(screen.getByText(/running suite 1/)).toBeTruthy();
		expect(screen.getByText("正在执行…")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /展开全部输出/ })).toBeNull();

		await userEvent.click(screen.getByRole("button", { name: "复制输出" }));
		expect(writeText).toHaveBeenLastCalledWith("compiling...\nrunning suite 1");

		// 命令完成并带长输出：无缝切换为终态单输出区，并自动折叠（底部唯一展开按钮）。
		const finalLongOutput = Array.from({ length: 12 }, (_, index) => `done-${index + 1}`).join("\n");
		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={finalLongOutput}
					streamingOutput={undefined}
					status="success"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={850}
					phases={undefined}
				/>
			</Provider>,
		);

		expect(screen.queryByText("实时")).toBeNull();
		expect(screen.queryByText("正在执行…")).toBeNull();
		expect(screen.queryByText(/done-12/)).toBeNull();
		expect(screen.getAllByRole("button", { name: "展开全部输出（共 12 行）" })).toHaveLength(1);
	});

	it("流式输出默认自动滚底；用户向上滚动后暂停强制滚底，滚回底部后恢复跟随", () => {
		const store = createStore();
		const { container, rerender } = render(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput="line 1"
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);

		const scrollBox = container.querySelector("[data-bash-streaming-output] .overflow-auto") as HTMLDivElement;
		expect(scrollBox).toBeTruthy();
		Object.defineProperty(scrollBox, "scrollHeight", { configurable: true, get: () => 500 });
		Object.defineProperty(scrollBox, "clientHeight", { configurable: true, get: () => 200 });

		// 初始贴底态：新输出到来自动滚到底部 (500)。
		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput={"line 1\nline 2"}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);
		expect(scrollBox.scrollTop).toBe(500);

		// 用户手动上滚至顶部 (distanceFromBottom = 300 > 24)，新输出到达时不再强行拉底。
		scrollBox.scrollTop = 0;
		fireEvent.scroll(scrollBox);
		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput={"line 1\nline 2\nline 3"}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);
		expect(scrollBox.scrollTop).toBe(0);

		// 用户滚回距底部 <= 24px 区域后恢复自动滚底。
		scrollBox.scrollTop = 285;
		fireEvent.scroll(scrollBox);
		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run test"
					result={undefined}
					streamingOutput={"line 1\nline 2\nline 3\nline 4"}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);
		expect(scrollBox.scrollTop).toBe(500);
	});

	it("实时流与终态展示终端 ANSI 彩色高亮且不露出转义码，复制输出始终得到干净纯文本", async () => {
		const store = createStore();
		const liveAnsi = "\u001b[1m\u001b[46m RUN \u001b[49m\u001b[22m \u001b[36mv3.2.6\u001b[39m";
		const finalAnsi = [
			"\u001b[1m\u001b[46m RUN \u001b[49m\u001b[22m \u001b[36mv3.2.6\u001b[39m",
			"\u001b[32m✓ test/a.test.ts\u001b[39m",
			"\u001b[31m× test/b.test.ts\u001b[39m",
		].join("\n");
		const finalPlain = " RUN  v3.2.6\n✓ test/a.test.ts\n× test/b.test.ts";

		const { container, rerender } = render(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run verify:runtime-contract"
					result={undefined}
					streamingOutput=" RUN  v3.2.6"
					streamingAnsiOutput={liveAnsi}
					status="pending"
					isError={false}
					startedAt={1_700_000_000_000}
					durationMs={undefined}
					phases={undefined}
				/>
			</Provider>,
		);

		const livePre = container.querySelector("[data-bash-streaming-output] pre");
		expect(livePre?.textContent).toBe(" RUN  v3.2.6");
		expect(livePre?.textContent).not.toContain("[46m");
		expect(livePre?.querySelector("span")?.style.backgroundColor).toBe("var(--term-cyan, rgb(125, 207, 255))");

		await userEvent.click(screen.getByRole("button", { name: "复制输出" }));
		expect(writeText).toHaveBeenLastCalledWith(" RUN  v3.2.6");

		rerender(
			<Provider store={store}>
				<BashTerminalCard
					command="bun run verify:runtime-contract"
					result={finalPlain}
					ansiResult={finalAnsi}
					streamingOutput={undefined}
					streamingAnsiOutput={undefined}
					status="error"
					isError
					startedAt={1_700_000_000_000}
					durationMs={1_400}
					phases={undefined}
				/>
			</Provider>,
		);

		const allPres = container.querySelectorAll("pre");
		const outputPre = allPres[allPres.length - 1];
		expect(outputPre?.textContent).toBe(finalPlain);
		expect(outputPre?.textContent).not.toContain("[31m");
		const coloredSpans = Array.from(outputPre?.querySelectorAll("span") ?? []);
		expect(coloredSpans.some((span) => span.style.color.includes("--term-green"))).toBe(true);
		expect(coloredSpans.some((span) => span.style.color.includes("--term-red"))).toBe(true);

		// 按钮仍在刚复制完的「已复制」反馈窗口内，再次点击应复制到终态的纯文本输出。
		await userEvent.click(screen.getByRole("button", { name: /复制输出|已复制/ }));
		expect(writeText).toHaveBeenLastCalledWith(finalPlain);
	});
});
