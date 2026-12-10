// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SettingsSidebarView } from "@tengen-agent/theme-ui/settings";

const TABS = [
	{ key: "general", icon: "icon-[a]", label: "通用设置" },
	{ key: "models", icon: "icon-[b]", label: "模型配置", beta: true },
];

type SidebarOverrides = Partial<Parameters<typeof SettingsSidebarView>[0]>;

function renderSidebar(overrides: SidebarOverrides = {}) {
	const onSelectTab = vi.fn();
	const view = (extra: SidebarOverrides) => (
		<SettingsSidebarView
			activeTab="general"
			betaBadgeLabel="BETA"
			narrow={false}
			onSelectTab={onSelectTab}
			tabs={TABS}
			title="设置"
			{...overrides}
			{...extra}
		/>
	);
	const rendered = render(view({}));
	return {
		onSelectTab,
		rerender: (extra: SidebarOverrides) => rendered.rerender(view(extra)),
	};
}

describe("SettingsSidebarView", () => {
	it("悬停或聚焦标签只预取代码，点击选择该标签", () => {
		const onTabIntent = vi.fn();
		const { onSelectTab } = renderSidebar({ onTabIntent });
		const settings = screen.getByRole("button", { name: "通用设置" });
		fireEvent.mouseEnter(settings);
		fireEvent.focus(settings);
		expect(onTabIntent).toHaveBeenCalledWith("general");
		expect(onSelectTab).not.toHaveBeenCalled();
		fireEvent.click(settings);
		expect(onSelectTab).toHaveBeenCalledWith("general");
	});

	it("点击不同标签触发 onSelectTab，且标题不带窗口拖拽区类", async () => {
		const { onSelectTab } = renderSidebar();

		await userEvent.click(screen.getByText("模型配置"));

		expect(onSelectTab).toHaveBeenCalledWith("models");
		expect(screen.getByText("设置").parentElement?.className).not.toContain("drag-region");
	});

	it("窄侧栏隐藏文字与标题，仅保留图标入口", () => {
		renderSidebar({ narrow: true });

		expect(screen.queryByText("设置")).toBeNull();
		expect(screen.queryByText("通用设置")).toBeNull();
		expect(screen.getAllByRole("button")).toHaveLength(2);
	});

	it("标签超出视口时导航区可滚动、隐藏滚动条，并只在有内容的一侧渐隐", () => {
		const { container } = render(
			<SettingsSidebarView
				activeTab="general"
				betaBadgeLabel="BETA"
				narrow={false}
				onSelectTab={vi.fn()}
				tabs={TABS}
				title="设置"
			/>,
		);
		const nav = container.querySelector("nav") as HTMLElement;
		expect(nav.className).toContain("no-scrollbar");
		expect(nav.className).toContain("overflow-y-auto");
		// 内容未超出时不挂 mask，避免无端淡掉首尾行
		expect(nav.style.maskImage).toBeFalsy();

		const metrics = { scrollHeight: 600, clientHeight: 200, scrollTop: 0 };
		for (const [key, value] of Object.entries(metrics)) {
			Object.defineProperty(nav, key, { configurable: true, writable: true, value });
		}
		fireEvent.scroll(nav);
		// 在顶部：只有底部渐隐
		expect(nav.style.maskImage).toContain("black, black");
		expect(nav.style.maskImage).toContain("transparent)");

		(nav as unknown as { scrollTop: number }).scrollTop = 100;
		fireEvent.scroll(nav);
		expect(nav.style.maskImage).toMatch(/^linear-gradient\(to bottom, transparent, black/);
		expect(nav.style.maskImage).toContain("calc(100% - 24px), transparent)");

		(nav as unknown as { scrollTop: number }).scrollTop = 400;
		fireEvent.scroll(nav);
		// 到底：只有顶部渐隐
		expect(nav.style.maskImage).toMatch(/black, black\)$/);
	});
});
