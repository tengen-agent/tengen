// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			if (key === "thinkingBlock.title") return "思考过程";
			if (key === "thinkingBlock.lineCount") return `${values?.count} 行`;
			return key;
		},
	}),
}));

import { LiveThinkingView } from "@tengen-agent/theme-ui/chat";
import { ConciseThinkingBlockView, ThinkingBlockView } from "./ThinkingBlock";

afterEach(cleanup);

describe("ThinkingBlockView", () => {
	it("历史思考是折叠条，正文默认不展开", () => {
		render(<ThinkingBlockView blockId="thinking-1" text={"第一行\n第二行"} />);

		const toggle = screen.getByRole("button");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(screen.getByText("思考过程")).toBeTruthy();
		expect(screen.getByText("2 行")).toBeTruthy();
		expect(toggle.closest("[data-font-scope='process']")).not.toBeNull();
	});

	it("折叠条的「思考」与工具名同在位置一，思考摘要没有描述可让、就在位置二", () => {
		render(<ConciseThinkingBlockView blockId="thinking-1" text="先核对样式定义。" title="思考" />);

		expect(screen.getByText("思考").getAttribute("data-process-slot")).toBe("title");
		expect(screen.getByText(/先核对样式定义/).getAttribute("data-process-slot")).toBe("detail");
	});

	it("展开后将思考过程内容按 Markdown 渲染且保留执行过程字号作用域", async () => {
		const user = userEvent.setup();
		const { container } = render(
			<ThinkingBlockView
				blockId="thinking-1"
				text={"**Checking parser release history**\n\n- Inspect `events.ts`\n- Verify adapter"}
			/>,
		);

		const toggle = screen.getByRole("button");
		await user.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");

		const strong = container.querySelector("strong");
		expect(strong?.textContent).toBe("Checking parser release history");
		const inlineCode = container.querySelector("code");
		expect(inlineCode?.textContent).toBe("events.ts");
		expect(container.querySelectorAll("li")).toHaveLength(2);
		expect(container.textContent).not.toContain("**Checking parser release history**");
		expect(strong?.closest(".whitespace-pre-wrap")).toBeNull();
		expect(strong?.closest("[data-font-scope='process']")).not.toBeNull();
	});
});

describe("ConciseThinkingBlockView", () => {
	it("Work 模式折叠思考展开后同样按 Markdown 渲染", async () => {
		const user = userEvent.setup();
		const { container } = render(
			<ConciseThinkingBlockView
				blockId="thinking-1"
				title="思考"
				text={"**Inspecting installed type definitions**\n\n检查 `responses.d.ts`"}
			/>,
		);

		await user.click(screen.getByRole("button"));

		expect(container.querySelector("strong")?.textContent).toBe("Inspecting installed type definitions");
		expect(container.querySelector("code")?.textContent).toBe("responses.d.ts");
		expect(container.textContent).not.toContain("**Inspecting installed type definitions**");
	});

	it("思考过程展开状态随设置 defaultExpanded 变化实时同步", () => {
		const { rerender } = render(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" defaultExpanded={false} />);
		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");

		rerender(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" defaultExpanded />);
		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");

		rerender(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" defaultExpanded={false} />);
		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
	});
});

describe("思考进行中", () => {
	const liveText = "**Checking parser release history**\n\n```ts\nconst x = 1;\n```";

	it("思考中就显示带图标的「思考」标题栏，默认展开 6 行高的滚底窗口并按 Markdown 渲染", () => {
		const { container } = render(
			<ConciseThinkingBlockView blockId="thinking-1" title="思考" text={liveText} live defaultExpanded={false} />,
		);

		const toggle = screen.getByRole("button", { name: "思考" });
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.querySelector("[data-execution-icon='thinking'][data-active]")).not.toBeNull();
		expect(container.querySelector("strong")?.textContent).toBe("Checking parser release history");
		expect(container.querySelector("pre code")?.textContent).toBe("const x = 1;");
		expect(container.textContent).not.toContain("**Checking parser release history**");
		expect(container.querySelector("strong")?.closest("[data-font-scope='process']")).not.toBeNull();
		const viewport = container.querySelector<HTMLElement>("[style*='max-height']");
		expect(viewport?.style.maxHeight).toContain("* 6 + 16px");
	});

	it("Coding 模式思考中不显示跳动的行数，结束后再显示", () => {
		const { rerender } = render(<ThinkingBlockView blockId="thinking-1" text={"第一行\n第二行"} live />);
		expect(screen.getByText("思考过程")).toBeTruthy();
		expect(screen.queryByText("2 行")).toBeNull();

		rerender(<ThinkingBlockView blockId="thinking-1" text={"第一行\n第二行"} />);
		expect(screen.getByText("2 行")).toBeTruthy();
	});

	it("思考结束后滚底窗口先在原位收起，再换成同一个标题栏，点开看到完整正文", async () => {
		const user = userEvent.setup();
		const { container, rerender } = render(
			<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="第一段思考" live defaultExpanded={false} />,
		);
		const toggle = screen.getByRole("button", { name: "思考" });

		rerender(
			<ConciseThinkingBlockView
				blockId="thinking-1"
				title="思考"
				text={"第一段思考\n\n**结论**"}
				defaultExpanded={false}
			/>,
		);

		expect(screen.getByRole("button", { name: "思考" })).toBe(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.querySelector("[data-execution-icon='thinking'][data-active]")).toBeNull();
		// 窗口不是瞬间消失：先播完收起过渡，再换成完整正文的折叠面板。
		expect(container.querySelector("[style*='max-height']")).not.toBeNull();
		await waitFor(() => expect(container.querySelector("[style*='max-height']")).toBeNull());

		await user.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(container.querySelector("strong")?.textContent).toBe("结论");
	});

	it("关闭「思考完成后自动收起」时，思考结束后保持展开", () => {
		const { rerender } = render(
			<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" live defaultExpanded />,
		);
		rerender(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" defaultExpanded />);

		expect(screen.getByRole("button", { name: "思考" }).getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("思考内容")).toBeTruthy();
	});

	it("思考中手动收起后，思考结束也不会自己再展开", async () => {
		const user = userEvent.setup();
		const { rerender } = render(
			<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" live defaultExpanded />,
		);
		const toggle = screen.getByRole("button", { name: "思考" });

		await user.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");

		rerender(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text="思考内容" defaultExpanded />);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
	});
});

describe("思考单行摘要", () => {
	it("收起的历史思考在标题栏显示末尾摘要并作为按钮描述，展开后摘要让位给正文", async () => {
		const user = userEvent.setup();
		const text = "**Next** inspect @shikijs/core, update the configuration, and run bun install.";
		render(<ConciseThinkingBlockView blockId="thinking-1" title="思考" text={text} />);

		const toggle = screen.getByRole("button", { name: "思考" });
		const describedBy = toggle.getAttribute("aria-describedby");
		expect(describedBy).toBeTruthy();
		const excerpt = document.getElementById(describedBy as string);
		expect(excerpt?.textContent).toBe("…inspect @shikijs/core, update the configuration, and run bun install.");
		expect(toggle.contains(excerpt)).toBe(true);

		await user.click(toggle);
		expect(toggle.getAttribute("aria-describedby")).toBeNull();
		expect(document.getElementById(describedBy as string)).toBeNull();
	});

	it("思考中收起标题栏后，沿用原刷新门槛并展示更长的尾部摘要", async () => {
		const user = userEvent.setup();
		const first = "第一块思考内容正在分析问题来龙去脉以及涉及的模块";
		const second = "第二块思考内容开始比较两种修复方案的取舍与风险点";
		const third = "第三块思考内容确定最终方案并准备动手修改实现代码";
		expect([first, second, third].map((block) => Array.from(block).length)).toEqual([24, 24, 24]);
		const { rerender } = render(
			<ConciseThinkingBlockView blockId="thinking-live" title="思考" text={first} live defaultExpanded={false} />,
		);
		const toggle = screen.getByRole("button", { name: "思考" });
		await user.click(toggle);
		const excerpt = () => document.getElementById(toggle.getAttribute("aria-describedby") ?? "")?.textContent;
		expect(excerpt()).toBe(first);

		// 不满一块时不动。
		rerender(
			<ConciseThinkingBlockView
				blockId="thinking-live"
				title="思考"
				text={`${first}${second.slice(0, 10)}`}
				live
				defaultExpanded={false}
			/>,
		);
		expect(excerpt()).toBe(first);

		// 跨过多个更新门槛时合并提交，提交后仍能看到前面的上下文。
		rerender(
			<ConciseThinkingBlockView
				blockId="thinking-live"
				title="思考"
				text={`${first}${second}${third}`}
				live
				defaultExpanded={false}
			/>,
		);
		expect(excerpt()).toBe(first);
		await waitFor(() => expect(excerpt()).toBe(`${first}${second}${third}`));
	});
});

describe("思考摘要的流式词边界", () => {
	it("合并更新时不显示未写完的词，思考结束后显示完整尾词", async () => {
		const user = userEvent.setup();
		const first = "I will check the config. ";
		const text = `${first}Then update the existing configur`;
		const view = (value: string, live: boolean) => (
			<ConciseThinkingBlockView blockId="thinking-words" title="思考" text={value} live={live} />
		);
		const { rerender } = render(view(first, true));
		const toggle = screen.getByRole("button", { name: "思考" });
		await user.click(toggle);
		const excerpt = () => document.getElementById(toggle.getAttribute("aria-describedby") ?? "")?.textContent;
		expect(excerpt()).toBe(first.trim());

		rerender(view(text, true));
		await waitFor(() => expect(excerpt()).toBe(`${first}Then update the existing`));

		rerender(view(`${text}ation`, false));
		expect(excerpt()).toBe(`${first}Then update the existing configuration`);
	});
});

describe("LiveThinkingView", () => {
	it("进行中时直接展示正文，不给标题也不给折叠开关", () => {
		render(<LiveThinkingView text={"第一行\n第二行"} />);

		expect(screen.getByText(/第二行/)).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("追加新内容时就地换文本，不卸载重挂", () => {
		const { rerender } = render(<LiveThinkingView text="第一段思考" />);
		rerender(<LiveThinkingView text="第一段思考，第二段思考" />);

		expect(screen.getByText("第一段思考，第二段思考")).toBeTruthy();
	});
});
