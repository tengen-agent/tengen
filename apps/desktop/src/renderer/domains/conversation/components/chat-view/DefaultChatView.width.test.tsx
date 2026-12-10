// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import chat from "../../../../../shared/i18n/locales/en/chat.json";
import { CHAT_CONTENT_WIDTH_KEY } from "./chat-content-width";
import { DefaultChatView } from "./DefaultChatView";

vi.mock("@domains/activity-panel/components/ActivityPanel", () => ({
	ActivityPanel: () => <aside>Activity panel</aside>,
	CurrentScenarioActivityPanel: () => <aside>Activity panel</aside>,
}));
vi.mock("@domains/bottom-panel/components/BottomPanelHost", () => ({
	BottomPanelHost: () => <section>Terminal panel</section>,
}));
vi.mock("../ChatExportHost", () => ({ ChatExportHost: () => null }));

const i18n = createInstance();
await i18n.init({ lng: "en", ns: ["chat"], resources: { en: { chat } } });
const width = (side: "left" | "right" = "right") =>
	screen.getByRole("separator", { name: `Resize conversation content (${side})` });

function conversation(id: string) {
	return (
		<I18nextProvider i18n={i18n}>
			<DefaultChatView messages={[]} workspace={{ id, cwd: null, runtimeIds: [] }} workSurface={null}>
				<p>Message from {id}</p>
				<textarea aria-label="Message" />
			</DefaultChatView>
		</I18nextProvider>
	);
}

let paneWidth: number;
let resize: (() => void) | undefined;
let frameId: number;
const frames = new Map<number, FrameRequestCallback>();

function resizePane(nextWidth: number) {
	paneWidth = nextWidth;
	act(() => resize?.());
}

function preview() {
	act(() => {
		for (const [id, frame] of frames) {
			frames.delete(id);
			frame(0);
		}
	});
}

beforeEach(() => {
	paneWidth = 1300;
	frameId = 0;
	vi.stubGlobal("PointerEvent", class extends MouseEvent {
		readonly pointerId: number;
		constructor(type: string, init: PointerEventInit = {}) {
			super(type, init);
			this.pointerId = init.pointerId ?? 0;
		}
	});
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => paneWidth);
	vi.stubGlobal("ResizeObserver", class {
		constructor(callback: () => void) { resize = callback; }
		observe() {}
		disconnect() { resize = undefined; }
	});
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++frameId, callback);
		return frameId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});

afterEach(() => {
	cleanup();
	localStorage.removeItem(CHAT_CONTENT_WIDTH_KEY);
	frames.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("conversation content width", () => {
	it("resizes both edges together, survives reopening and only temporarily shrinks beside a panel", () => {
		const first = render(conversation("first"));
		const right = width();
		const content = document.getElementById(right.getAttribute("aria-controls") ?? "");
		expect(content?.contains(screen.getByRole("textbox", { name: "Message" }))).toBe(true);
		expect(content?.contains(screen.getByText("Message from first"))).toBe(true);
		expect(content?.parentElement?.contains(screen.getByText("Terminal panel"))).toBe(false);
		expect(content?.parentElement?.contains(screen.getByText("Activity panel"))).toBe(false);
		expect(right.getAttribute("aria-valuenow")).toBe("768");

		fireEvent.pointerDown(right, { pointerId: 1, button: 0, clientX: 900 });
		fireEvent.pointerMove(right, { pointerId: 1, clientX: 972 });
		preview();
		expect(document.activeElement).toBe(right);
		expect(width("left").getAttribute("aria-valuenow")).toBe("912");
		expect(content?.parentElement?.style.getPropertyValue("--conversation-content-width")).toBe("912px");
		expect(localStorage.getItem(CHAT_CONTENT_WIDTH_KEY)).toBeNull();
		fireEvent.pointerUp(right, { pointerId: 1, clientX: 980 });
		expect(localStorage.getItem(CHAT_CONTENT_WIDTH_KEY)).toBe("928");

		resizePane(820);
		expect(width().getAttribute("aria-valuenow")).toBe("756");
		expect(localStorage.getItem(CHAT_CONTENT_WIDTH_KEY)).toBe("928");
		resizePane(545);
		expect(screen.queryByRole("separator")).toBeNull();
		resizePane(1300);
		expect(width().getAttribute("aria-valuenow")).toBe("928");

		first.unmount();
		render(conversation("next"));
		expect(width().getAttribute("aria-valuenow")).toBe("928");
		fireEvent.doubleClick(width("left"));
		expect(width().getAttribute("aria-valuenow")).toBe("768");
		expect(localStorage.getItem(CHAT_CONTENT_WIDTH_KEY)).toBeNull();
	});

	it("keeps keyboard and both pointer directions consistent and cancels without overwriting the preference", () => {
		localStorage.setItem(CHAT_CONTENT_WIDTH_KEY, "800");
		render(conversation("history"));
		const left = width("left");
		fireEvent.keyDown(left, { key: "ArrowLeft" });
		fireEvent.keyDown(width(), { key: "ArrowRight", shiftKey: true });
		expect(left.getAttribute("aria-valuenow")).toBe("864");
		for (const cancel of [
			() => fireEvent.keyDown(left, { key: "Escape" }),
			() => fireEvent.pointerCancel(left, { pointerId: 4 }),
			() => fireEvent(left, new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 4 })),
		]) {
			fireEvent.pointerDown(left, { pointerId: 4, button: 0, clientX: 400 });
			fireEvent.pointerMove(left, { pointerId: 4, clientX: 360 });
			preview();
			expect(left.getAttribute("aria-valuenow")).toBe("944");
			cancel();
			expect(left.getAttribute("aria-valuenow")).toBe("864");
			expect(localStorage.getItem(CHAT_CONTENT_WIDTH_KEY)).toBe("864");
		}
		fireEvent.keyDown(left, { key: "Home" });
		expect(left.getAttribute("aria-valuenow")).toBe("768");
	});
});
