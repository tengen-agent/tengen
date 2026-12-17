// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WorkflowTabPanelView } from "./WorkflowTabPanelView";

it("按选择状态切换任务、终止操作和宿主提供的记录入口", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const names = ["检查", "调研", "设计", "开发", "审查", "修订", "复核", "验证"];
	let selected = "检查";
	const stopped = new Set<string>();
	function render() {
		act(() =>
			root.render(
				<WorkflowTabPanelView
					items={names.map((id, index) => ({
						id,
						name: id,
						role: index ? "worker" : "workflow",
						durationLabel: "14 秒",
						statusIcon: "",
						statusLabel: index ? "已完成" : "运行中",
						statusClassName: "",
						objective: `${id}目标`,
						usageLabel: "",
						progressLabel: "",
						selected: selected === id,
						active: !index && !stopped.has(id),
					}))}
					emptyLabel="无任务"
					stopLabel="停止"
					noTranscriptLabel="准备中"
					hasTranscript={selected === "验证"}
					messageList="记录内容"
					onSelect={(id) => {
						selected = id;
					}}
					onStop={(id) => stopped.add(id)}
				>
					{selected === "验证" && <a href="#viewer">完整记录</a>}
				</WorkflowTabPanelView>,
			),
		);
	}
	try {
		render();
		expect(host.textContent).toContain("worker · 已完成 · 14 秒");
		expect(host.textContent).toContain("准备中");
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="停止"]')?.click());
		render();
		expect(host.querySelector('[aria-label="停止"]')).toBeNull();
		expect(host.textContent).toContain("检查目标");
		const rows = host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
		expect(rows).toHaveLength(names.length);
		const last = rows[rows.length - 1]!;
		act(() => last.click());
		render();
		expect(last.getAttribute("aria-pressed")).toBe("true");
		expect(host.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
		expect(host.textContent).toContain("验证目标");
		expect(host.textContent).toContain("记录内容");
		expect(host.querySelector("a")?.textContent).toBe("完整记录");
		expect(host.querySelector('[aria-label="停止"]')).toBeNull();
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
