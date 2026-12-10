// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SidebarNavItem } from "@tengen-agent/theme-sdk/sidebar";
import { SidebarNavMorePanel } from "@tengen-agent/theme-ui/sidebar/SidebarNavMorePanel";
import { afterEach, describe, expect, it } from "vitest";

afterEach(cleanup);

function item(key: string, label: string, locked = false): SidebarNavItem {
	return { key, label, icon: "icon-[solar--home-linear]", active: false, type: "custom", locked } as unknown as SidebarNavItem;
}

const noop = () => {};
const dragProps = {
	itemProps: () => ({ draggable: true, onDragStart: noop, onDragEnd: noop, onDragOver: noop, onDrop: noop }),
	regionProps: () => ({ onDragOver: noop, onDrop: noop }),
	isDropBefore: () => false,
	isDropAtEnd: () => false,
	draggingKey: null,
};

function renderPanel(
	pinnedItems: SidebarNavItem[],
	moreItems: SidebarNavItem[],
	pluginItems: SidebarNavItem[] = [],
	onItemClick: (navItem: SidebarNavItem) => void = noop,
) {
	return render(
		<SidebarNavMorePanel
			canPinMore
			drag={dragProps as never}
			labels={{
				pinnedTitle: "自定义导航",
				moreTitle: "更多",
				pluginsTitle: "插件配置",
				pin: "置顶",
				unpin: "取消置顶",
				pinFull: "已满",
				reset: "重置",
			}}
			moreItems={moreItems}
			pluginItems={pluginItems}
			onItemClick={onItemClick}
			onPin={noop}
			onReset={noop}
			onUnpin={noop}
			pinnedItems={pinnedItems}
		/>,
	);
}

describe("SidebarNavMorePanel", () => {
	it("does not list locked pinned entries such as 新会话, which are fixed at the top anyway", () => {
		renderPanel([item("new", "新会话", true), item("abilities", "能力")], [item("auto", "自动化")]);

		expect(screen.queryByText("新会话")).toBeNull();
		expect(screen.getByText("能力")).toBeTruthy();
		expect(screen.getByText("自动化")).toBeTruthy();
		expect(screen.queryByText("插件配置")).toBeNull();
	});

	it("renders off-sidebar plugin settings in a dedicated non-pinnable section at the bottom", () => {
		const clicked: SidebarNavItem[] = [];
		const gitSettings = item("workspace:git/settings", "Git 设置");
		renderPanel([item("abilities", "能力")], [item("auto", "自动化")], [gitSettings], (navItem) => {
			clicked.push(navItem);
		});

		expect(screen.getByText("插件配置")).toBeTruthy();
		const gitButton = screen.getByRole("button", { name: "Git 设置" });
		expect(gitButton.closest("[draggable='true']")).toBeNull();
		// 仅常规收纳项「自动化」带置顶按钮，插件配置项不带置顶动作
		expect(screen.getAllByRole("button", { name: "置顶" })).toHaveLength(1);

		fireEvent.click(gitButton);
		expect(clicked).toEqual([gitSettings]);
	});
});
