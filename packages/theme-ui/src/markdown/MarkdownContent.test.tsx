// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MarkdownDefinition } from "./definition";
import { MarkdownContent } from "./MarkdownContent";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// jsdom 没有 ResizeObserver，表格组件依赖它做宽度测量。
if (typeof globalThis.ResizeObserver !== "function") {
	globalThis.ResizeObserver = class {
		observe(): void {}
		unobserve(): void {}
		disconnect(): void {}
	} as unknown as typeof ResizeObserver;
}

const mounted: Root[] = [];

const hostProps = {
	theme: "light",
	labels: { copy: "Copy", copied: "Copied" },
	getFileIconClass: () => "",
	onOpenFile: () => {},
	onOpenUrl: () => {},
} as const;

/** Stands in for a parser bug: throws whenever the source contains BOOM. */
const failingDefinition: MarkdownDefinition = {
	remarkPlugins: [
		() => (_tree: unknown, file: { value: unknown }) => {
			if (String(file.value).includes("BOOM")) throw new RangeError("Cannot access index `8` in a splice buffer");
		},
	],
};

describe("MarkdownContent", () => {
	afterEach(() => {
		for (const root of mounted.splice(0)) act(() => root.unmount());
		vi.restoreAllMocks();
	});

	it("falls back to plain text when parsing fails, and recovers once the text changes", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const container = document.createElement("div");
		const root = createRoot(container);
		mounted.push(root);

		act(() => root.render(<MarkdownContent text={"**BOOM** 第一行\n第二行"} definition={failingDefinition} {...hostProps} />));
		expect(container.querySelector("strong")).toBeNull();
		expect(container.textContent).toBe("**BOOM** 第一行\n第二行");

		act(() => root.render(<MarkdownContent text="**fine**" definition={failingDefinition} {...hostProps} />));
		expect(container.querySelector("strong")?.textContent).toBe("fine");
	});

	it("drains a large unrevealed burst smoothly when streaming finishes instead of dumping it in one frame, while flushing small tails immediately", () => {
		vi.useFakeTimers();
		try {
			const container = document.createElement("div");
			const root = createRoot(container);
			mounted.push(root);

			const burst = "这是一段在执行过程结束后集中到达的长正文内容，用来验证流式结束时不会一帧全部砸出来。".repeat(8);
			act(() => root.render(<MarkdownContent text="" isStreamingTail {...hostProps} />));
			act(() => root.render(<MarkdownContent text={burst} isStreamingTail {...hostProps} />));
			const shownBeforeEnd = container.textContent?.length ?? 0;
			expect(shownBeforeEnd).toBeGreaterThan(0);
			expect(shownBeforeEnd).toBeLessThan(burst.length);

			// Stream ends immediately while most of the burst is still buffered.
			act(() => root.render(<MarkdownContent text={burst} isStreamingTail={false} {...hostProps} />));
			const shownOnEnd = container.textContent?.length ?? 0;
			expect(shownOnEnd).toBeLessThan(burst.length);

			// Bounded drain finishes smoothly within ~500ms without dragging on.
			act(() => {
				vi.advanceTimersByTime(600);
			});
			expect(container.textContent).toBe(burst);

			// Short remaining tail still flushes immediately when streaming ends.
			const shortContainer = document.createElement("div");
			const shortRoot = createRoot(shortContainer);
			mounted.push(shortRoot);
			const shortText = "简短结尾提示。";
			act(() => shortRoot.render(<MarkdownContent text="" isStreamingTail {...hostProps} />));
			act(() => shortRoot.render(<MarkdownContent text={shortText} isStreamingTail={false} {...hostProps} />));
			expect(shortContainer.textContent).toBe(shortText);
		} finally {
			vi.useRealTimers();
		}
	});

	describe("externally paced streaming tail", () => {
		function mount() {
			const container = document.createElement("div");
			const root = createRoot(container);
			mounted.push(root);
			const render = (text: string, isStreamingTail = true) =>
				act(() =>
					root.render(
						<MarkdownContent text={text} isStreamingTail={isStreamingTail} pacing="external" {...hostProps} />,
					),
				);
			return { container, render };
		}

		it("shows exactly the text the host has released, including an unfinished trailing word", () => {
			const { container, render } = mount();
			render("Hello there, gene");
			expect(container.textContent).toBe("Hello there, gene");
			render("Hello there, general Kenobi");
			expect(container.textContent).toBe("Hello there, general Kenobi");
		});

		it("fades in only the newly appended text and unwraps it once the fade is over", () => {
			vi.useFakeTimers();
			try {
				const { container, render } = mount();
				render("First part.");
				render("First part. Second part.");
				const fading = Array.from(container.querySelectorAll(".streaming-fade"), (node) => node.textContent ?? "");
				expect(fading.join("").endsWith(" Second part.")).toBe(true);

				act(() => {
					vi.advanceTimersByTime(500);
				});
				expect(container.querySelector(".streaming-fade")).toBeNull();
				expect(container.textContent).toBe("First part. Second part.");
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not fade a rewrite or text that is no longer the streaming tail", () => {
			const { container, render } = mount();
			render("Draft answer.");
			render("Replacement answer.");
			expect(container.querySelector(".streaming-fade")).toBeNull();
			render("Replacement answer. Final words.", false);
			expect(container.querySelector(".streaming-fade")).toBeNull();
			expect(container.textContent).toBe("Replacement answer. Final words.");
		});
	});

	it("超长表格直接按纯文本渲染，不进 Markdown 管线", () => {
		let text = "| id | user | amount | status |\n|---|---|---|---|\n";
		for (let index = 0; index < 4000; index += 1) text += `| ${index} | usr_${index} | ${index * 3} | ok |\n`;
		const container = document.createElement("div");
		const root = createRoot(container);
		mounted.push(root);

		act(() => root.render(<MarkdownContent text={text} {...hostProps} />));

		expect(container.querySelector("table")).toBeNull();
		expect(container.querySelector("td")).toBeNull();
		expect(container.textContent).toContain("| 3999 | usr_3999 | 11997 | ok |");
	});

	describe("软换行", () => {
		function renderMarkdown(text: string, preserveLineBreaks?: boolean) {
			const container = document.createElement("div");
			const root = createRoot(container);
			mounted.push(root);
			act(() => root.render(<MarkdownContent text={text} preserveLineBreaks={preserveLineBreaks} {...hostProps} />));
			return container;
		}

		it("默认按 CommonMark 把段内单个换行当作空白，不插入 <br>", () => {
			const container = renderMarkdown("第一行\n第二行");
			expect(container.querySelector("br")).toBeNull();
			expect(container.querySelector("p")?.textContent).toBe("第一行\n第二行");
		});

		it("preserveLineBreaks 时段落、强调与列表续行里的单个换行都显示为换行", () => {
			const container = renderMarkdown("第一行\n第二行 **粗\n体**\n\n- 列表项\n  续行", true);
			const paragraph = container.querySelector("p");
			// 一处在正文、一处在粗体内部。
			expect(paragraph?.querySelectorAll("br")).toHaveLength(2);
			expect(paragraph?.querySelector("strong")?.querySelectorAll("br")).toHaveLength(1);
			expect(container.querySelector("li")?.querySelectorAll("br")).toHaveLength(1);
			expect(paragraph?.textContent).toBe("第一行\n第二行 粗\n体");
		});

		it("preserveLineBreaks 不改动代码块与链接文字", () => {
			const container = renderMarkdown("```\nconst a = 1;\nconst b = 2;\n```\n\n[链接\n文字](#part)", true);
			expect(container.querySelectorAll("br")).toHaveLength(0);
			expect(container.querySelector('[title="#part"]')?.textContent).toBe("链接\n文字");
		});
	});

	it("短表格仍然按表格渲染", () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		mounted.push(root);

		act(() => root.render(<MarkdownContent text={"| id | status |\n|---|---|\n| 1 | ok |\n"} {...hostProps} />));

		expect(container.querySelector("table")).not.toBeNull();
		expect(container.querySelector("td")?.textContent).toBe("1");
	});
});
