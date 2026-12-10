// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ThinkingBlock } from "./ThinkingBlockView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("a settled excerpt shows its complete tail and cancels a queued streaming update", () => {
	vi.useFakeTimers();
	const container = document.createElement("div");
	const root = createRoot(container);
	const render = (text: string, live: boolean) => act(() => root.render(<ThinkingBlock.Excerpt text={text} live={live} />));
	try {
		const first = "Start by checking files. ";
		const pending = `${first}Then update the existing configur`;
		const settled = `${pending}ation`;
		render(first, true);
		expect(container.textContent).toBe(first.trim());
		render(pending, true);
		expect(container.textContent).toBe(first.trim());

		render(settled, false);
		expect(container.textContent).toBe(settled);
		render("New thought", true);
		act(() => vi.runAllTimers());
		expect(container.textContent).toBe("");
	} finally {
		act(() => root.unmount());
		vi.useRealTimers();
	}
});
