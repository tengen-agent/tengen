// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { DrawerCard, type DrawerTab } from "./DrawerCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function createTabs(): DrawerTab[] {
	return [
		{
			id: "queue",
			label: "队列",
			color: "bg-primary",
			desc: "1 条待发",
			content: <div data-testid="queue-body">排队内容</div>,
		},
	];
}

function ControlledDrawerHost({ initialTab }: { initialTab: string | null }) {
	const [activeTab, setActiveTab] = useState<string | null>(initialTab);
	return (
		<DrawerCard
			tabs={createTabs()}
			activeTabId={activeTab}
			onActiveTabChange={setActiveTab}
			labels={{ expand: "展开", collapse: "收起" }}
		/>
	);
}

describe("DrawerCard", () => {
	it("在标题栏最右侧渲染折叠/展开箭头按钮，并按当前状态切换展开内容", () => {
		const container = document.createElement("div");
		const root = createRoot(container);

		try {
			act(() => {
				root.render(<ControlledDrawerHost initialTab="queue" />);
			});

			const collapseButton = container.querySelector<HTMLButtonElement>('button[aria-label="收起"]');
			expect(collapseButton).not.toBeNull();
			expect(collapseButton?.getAttribute("aria-expanded")).toBe("true");
			expect(container.textContent).toContain("排队内容");

			act(() => {
				collapseButton?.click();
			});

			const expandButton = container.querySelector<HTMLButtonElement>('button[aria-label="展开"]');
			expect(expandButton).not.toBeNull();
			expect(expandButton?.getAttribute("aria-expanded")).toBe("false");

			act(() => {
				expandButton?.click();
			});

			const reopenedButton = container.querySelector<HTMLButtonElement>('button[aria-label="收起"]');
			expect(reopenedButton).not.toBeNull();
			expect(reopenedButton?.getAttribute("aria-expanded")).toBe("true");
			expect(container.textContent).toContain("排队内容");
		} finally {
			act(() => root.unmount());
		}
	});
});
