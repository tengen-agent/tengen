// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SettingsSidebarView } from "./SettingsSidebarView";

it("窄设置栏保留可访问标签和选中状态，图标可切换设置页", () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const selected: string[] = [];
	try {
		act(() => root.render(
			<SettingsSidebarView
				title="设置"
				narrow
				activeTab="models"
				betaBadgeLabel="Beta"
				onSelectTab={(key) => selected.push(key)}
				tabs={[
					{ key: "models", icon: "models-icon", label: "模型", iconTone: 2 },
					{ key: "general", icon: "gear-icon", label: "通用" },
				]}
			/>,
		));
		expect(host.textContent).not.toContain("模型");
		expect(host.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toBe("模型");
		act(() => host.querySelector<HTMLButtonElement>('button[aria-label="通用"]')?.click());
		expect(selected).toEqual(["general"]);
	} finally {
		act(() => root.unmount());
	}
});
