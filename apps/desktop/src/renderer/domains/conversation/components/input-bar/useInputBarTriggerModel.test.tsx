// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useInputBarTriggerModel } from "./useInputBarTriggerModel";

const focusInputEditor = vi.hoisted(() => vi.fn());

vi.mock("./editor/inputEditorHandle", async () => ({
	...(await vi.importActual<typeof import("./editor/inputEditorHandle")>("./editor/inputEditorHandle")),
	focusInputEditor,
}));

Object.defineProperty(window, "tengen", {
	configurable: true,
	value: {
		config: {
			get: vi.fn(async () => ({})),
			onShortcutsChanged: vi.fn(() => () => undefined),
		},
	},
});

function renderTriggerModel(runtimeId = "runtime-1") {
	return renderHook(
		({ id }: { id: string }) =>
			useInputBarTriggerModel({
				hasSession: true,
				isStreaming: false,
				isEmpty: true,
				canSend: false,
				firstSuggestion: undefined,
				activeSession: { cwd: "C:/workspace", runtimeId: id },
				focusInputRequest: 0,
				onSend: vi.fn(async () => undefined),
				onAbort: vi.fn(async () => undefined),
			}),
		{ initialProps: { id: runtimeId } },
	);
}

describe("useInputBarTriggerModel", () => {
	beforeEach(() => focusInputEditor.mockClear());

	it("focuses the editor when the command button opens the slash panel", () => {
		const { result } = renderTriggerModel();

		// Mounting a ready session also requests focus; isolate the button interaction itself.
		focusInputEditor.mockClear();
		act(() => result.current.handlePlusClick());

		expect(result.current.slashOpen).toBe(true);
		expect(focusInputEditor).toHaveBeenCalledOnce();
	});

	it("按 Esc 关闭斜杠面板后，同一次触发继续输入或退格不会重新弹出，删除或新触发后才恢复", () => {
		const { result } = renderTriggerModel();
		const anchor = { nodeKey: "text-1", startOffset: 0 };

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "", length: 1, anchor }));
		expect(result.current.slashOpen).toBe(true);

		act(() => result.current.handleSlashClose());
		expect(result.current.slashOpen).toBe(false);

		// 继续键入或退格修改同一处 `/` 的过滤词，面板保持关闭。
		act(() => result.current.handleTriggerChange({ kind: "slash", query: "背", length: 2, anchor }));
		expect(result.current.slashOpen).toBe(false);

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "背包", length: 3, anchor }));
		expect(result.current.slashOpen).toBe(false);

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "背", length: 2, anchor }));
		expect(result.current.slashOpen).toBe(false);

		// 结束当前触发（敲空格或删掉 `/`）后，再次输入 `/` 正常弹出。
		act(() => result.current.handleTriggerChange(null));
		act(() => result.current.handleTriggerChange({ kind: "slash", query: "", length: 1, anchor }));
		expect(result.current.slashOpen).toBe(true);
	});

	it("同一行内另一个位置出现新的 `/` 触发时正常弹出", () => {
		const { result } = renderTriggerModel();
		const firstAnchor = { nodeKey: "text-1", startOffset: 0 };
		const secondAnchor = { nodeKey: "text-1", startOffset: 6 };

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "foo", length: 4, anchor: firstAnchor }));
		act(() => result.current.handleSlashClose());
		expect(result.current.slashOpen).toBe(false);

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "foo", length: 4, anchor: secondAnchor }));
		expect(result.current.slashOpen).toBe(true);
	});

	it("点击命令按钮打开后按 Esc 关闭，不影响随后输入 `/` 正常弹出", () => {
		const { result } = renderTriggerModel();
		const anchor = { nodeKey: "text-1", startOffset: 0 };

		act(() => result.current.handlePlusClick());
		expect(result.current.slashOpen).toBe(true);

		act(() => result.current.handleSlashClose());
		expect(result.current.slashOpen).toBe(false);

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "", length: 1, anchor }));
		expect(result.current.slashOpen).toBe(true);
	});

	it("输入 `/` 后再次点击命令按钮关闭，继续输入也不会重新弹出", () => {
		const { result } = renderTriggerModel();
		const anchor = { nodeKey: "text-1", startOffset: 0 };

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "", length: 1, anchor }));
		expect(result.current.slashOpen).toBe(true);

		act(() => result.current.handlePlusClick());
		expect(result.current.slashOpen).toBe(false);

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "abc", length: 4, anchor }));
		expect(result.current.slashOpen).toBe(false);
	});

	it("reopens a dismissed @ panel after the trigger is deleted and pasted again, but stays closed while typing", () => {
		const { result } = renderTriggerModel();
		const anchor = { nodeKey: "text-1", startOffset: 0 };
		const partial = { kind: "at", query: "res", length: 4, anchor } as const;
		const mention = { kind: "at", query: "research", length: 9, anchor } as const;

		act(() => result.current.handleTriggerChange(partial));
		expect(result.current.atOpen).toBe(true);

		act(() => result.current.handleAtClose());
		expect(result.current.atOpen).toBe(false);

		act(() => result.current.handleTriggerChange(mention));
		expect(result.current.atOpen).toBe(false);

		act(() => result.current.handleTriggerChange(null));
		act(() => result.current.handleTriggerChange(mention));
		expect(result.current.atOpen).toBe(true);
	});

	it("切换会话时重置已打开与已抑制的触发状态", () => {
		const { result, rerender } = renderTriggerModel("runtime-1");
		const anchor = { nodeKey: "text-1", startOffset: 0 };

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "s", length: 2, anchor }));
		act(() => result.current.handleSlashClose());
		expect(result.current.slashOpen).toBe(false);

		rerender({ id: "runtime-2" });

		act(() => result.current.handleTriggerChange({ kind: "slash", query: "s", length: 2, anchor }));
		expect(result.current.slashOpen).toBe(true);
	});
});
