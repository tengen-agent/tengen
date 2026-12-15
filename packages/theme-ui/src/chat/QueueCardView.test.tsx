// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { QueueCardView } from "./QueueCardView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("QueueCardView", () => {
	it("点击消息正文不触发立即发送，右侧提供发送、编辑、删除三个按钮", () => {
		const events: Array<{ action: "send" | "edit" | "remove"; id: string }> = [];
		const container = document.createElement("div");
		const root = createRoot(container);

		try {
			act(() => {
				root.render(
					<QueueCardView
						items={[{ id: "msg-1", kind: "message", displayText: "检查接口参数", canSendNow: true }]}
						labels={{ empty: "空", sendNow: "立即发送", edit: "编辑", delete: "删除" }}
						onReorder={() => undefined}
						onSendNow={(id) => events.push({ action: "send", id })}
						onEdit={(id) => events.push({ action: "edit", id })}
						onRemove={(id) => events.push({ action: "remove", id })}
					/>,
				);
			});

			const textEl = Array.from(container.querySelectorAll("span")).find((el) => el.textContent === "检查接口参数");
			expect(textEl).toBeTruthy();
			expect(textEl?.closest("button")).toBeNull();

			act(() => {
				textEl?.click();
			});
			expect(events).toEqual([]);

			const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="立即发送"]');
			const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="编辑"]');
			const deleteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="删除"]');
			expect(sendBtn).not.toBeNull();
			expect(editBtn).not.toBeNull();
			expect(deleteBtn).not.toBeNull();

			act(() => {
				sendBtn?.click();
				editBtn?.click();
				deleteBtn?.click();
			});
			expect(events).toEqual([
				{ action: "send", id: "msg-1" },
				{ action: "edit", id: "msg-1" },
				{ action: "remove", id: "msg-1" },
			]);
		} finally {
			act(() => root.unmount());
		}
	});

	it("待插入的消息显示状态而不是重复发送按钮，其他消息仍能独立优先发送", () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		const selected: string[] = [];
		try {
			act(() => {
				root.render(
					<QueueCardView
						items={[
							{ id: "waiting", displayText: "检查参数", waitingLabel: "等待当前步骤完成" },
							{ id: "other", displayText: "补充测试" },
						]}
						labels={{ empty: "空", sendNow: "立即发送", delete: "删除" }}
						onReorder={() => undefined}
						onSendNow={(id) => selected.push(id)}
						onRemove={() => undefined}
					/>,
				);
			});
			expect(container.querySelector('[role="status"]')?.textContent).toBe("等待当前步骤完成");
			const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="立即发送"]');
			expect(buttons).toHaveLength(1);
			act(() => buttons[0]?.click());
			expect(selected).toEqual(["other"]);
		} finally {
			act(() => root.unmount());
		}
	});

	it("压缩项不提供发送与编辑按钮，压缩屏障后的消息保留编辑与删除但不提供立即发送", () => {
		const edited: string[] = [];
		const container = document.createElement("div");
		const root = createRoot(container);

		try {
			act(() => {
				root.render(
					<QueueCardView
						items={[
							{ id: "compact", kind: "context_compaction", displayText: "压缩上下文", canSendNow: false },
							{ id: "after", kind: "message", displayText: "屏障后消息", canSendNow: false },
						]}
						labels={{ empty: "空", sendNow: "立即发送", edit: "编辑", delete: "删除" }}
						onReorder={() => undefined}
						onSendNow={() => undefined}
						onEdit={(id) => edited.push(id)}
						onRemove={() => undefined}
					/>,
				);
			});

			expect(container.querySelectorAll('button[aria-label="立即发送"]')).toHaveLength(0);
			const editButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="编辑"]');
			expect(editButtons).toHaveLength(1);
			act(() => {
				editButtons[0]?.click();
			});
			expect(edited).toEqual(["after"]);

			const deleteButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="删除"]');
			expect(deleteButtons).toHaveLength(2);
		} finally {
			act(() => root.unmount());
		}
	});
});
