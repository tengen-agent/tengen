import type { View } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: class {} }));

import { type BackingWindowLike, BrowserBackingHost } from "./backing-host.js";

function createFakeBackingWindow(initialSize: { width: number; height: number }): BackingWindowLike & {
	destroyed: boolean;
	children: View[];
} {
	let width = Math.max(1024, initialSize.width);
	let height = Math.max(768, initialSize.height);
	const children: View[] = [];
	const win = {
		destroyed: false,
		children,
		isDestroyed: () => win.destroyed,
		getContentSize: () => [width, height] as [number, number],
		setContentSize: vi.fn((nextWidth: number, nextHeight: number) => {
			width = nextWidth;
			height = nextHeight;
		}),
		destroy: vi.fn(() => {
			win.destroyed = true;
		}),
		contentView: {
			get children() {
				return children;
			},
			addChildView(view: View) {
				if (!children.includes(view)) children.push(view);
			},
			removeChildView(view: View) {
				const idx = children.indexOf(view);
				if (idx >= 0) children.splice(idx, 1);
			},
		},
	};
	return win;
}

describe("BrowserBackingHost", () => {
	it("lazily creates a hidden window, grows to fit parked surfaces, and destroys itself when empty", () => {
		const windows: Array<ReturnType<typeof createFakeBackingWindow>> = [];
		const host = new BrowserBackingHost({
			createWindow: (size) => {
				const win = createFakeBackingWindow(size);
				windows.push(win);
				return win;
			},
		});

		const surfaceA = { id: "a" } as unknown as View;
		const surfaceB = { id: "b" } as unknown as View;

		expect(windows).toHaveLength(0);
		host.attach(surfaceA, { width: 800, height: 600 });
		expect(windows).toHaveLength(1);
		expect(host.parkedCount).toBe(1);
		expect(windows[0]?.children).toEqual([surfaceA]);

		host.attach(surfaceB, { width: 1400, height: 900 });
		expect(windows).toHaveLength(1);
		expect(windows[0]?.getContentSize()).toEqual([1400, 900]);
		expect(host.parkedCount).toBe(2);

		host.detach(surfaceA);
		expect(windows[0]?.destroyed).toBe(false);
		expect(host.parkedCount).toBe(1);

		host.detach(surfaceB);
		expect(host.parkedCount).toBe(0);
		expect(windows[0]?.destroyed).toBe(true);
	});
});
