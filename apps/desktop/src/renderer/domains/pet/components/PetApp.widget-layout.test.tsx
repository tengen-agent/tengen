// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PetCommand } from "../../../../shared/pet-ipc";
import { PetApp } from "./PetApp";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }),
}));

class FakeResizeObserver {
	observe(): void {}
	unobserve(): void {}
	disconnect(): void {}
}

describe("PetApp widget layout", () => {
	beforeEach(() => {
		vi.stubGlobal("ResizeObserver", FakeResizeObserver);
		window.history.replaceState({}, "", "/");
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		delete window.tengenPet;
	});

	function installPetBridge() {
		const events: string[] = [];
		let handler: ((command: PetCommand) => void) | undefined;
		window.tengenPet = {
			onCommand: (listener) => {
				handler = listener;
				return () => {
					handler = undefined;
				};
			},
			resizeByWheel: async () => undefined,
			resizeVideoByWheel: async () => {
				events.push("wheel");
			},
			reportClick: async (gesture) => {
				events.push(gesture);
			},
			beginWindowMove: async () => {
				events.push("begin");
			},
			moveWindow: async () => {
				events.push("move");
			},
			endWindowMove: async () => {
				events.push("end");
			},
			beginWindowResize: async () => undefined,
			setWindowSize: async () => undefined,
			setContentSize: async () => undefined,
			endWindowResize: async () => undefined,
			setVideoBaseSize: async () => undefined,
			setMousePassthrough: async () => undefined,
			setVideoHitbox: async () => undefined,
		};
		return {
			events,
			dispatch: (command: PetCommand) => {
				handler?.(command);
			},
		};
	}

	function renderPet() {
		const { events, dispatch } = installPetBridge();
		const view = render(<PetApp />);
		const shell = view.container.firstElementChild as HTMLElement;
		shell.setPointerCapture = vi.fn();
		const point = (type: string, screenX = 100, button = 0, clientX = 0) => {
			const event = new MouseEvent(type, { bubbles: true, screenX, button, clientX });
			fireEvent(shell, Object.assign(event, { pointerId: 1 }));
		};
		const click = (detail: number) => fireEvent.click(shell, { detail });
		return { events, point, click, shell, dispatch, unmount: view.unmount };
	}

	it("轻微抖动不移动桌宠，一组双击只上报一次首击和一次双击", async () => {
		const { events, point, click } = renderPet();
		for (const detail of [1, 2]) {
			point("pointerdown");
			point("pointermove", 104);
			point("pointerup", 104);
			click(detail);
			click(detail);
		}
		expect(events.filter((event) => event.endsWith("-click"))).toEqual(["single-click", "double-click"]);
		await waitFor(() => {
			expect(events.filter((event) => !event.endsWith("-click"))).toEqual(["begin", "end", "begin", "end"]);
		});
	});

	it("拖回原点不打开窗口，下一击不与拖动组成双击", async () => {
		const { events, point, click } = renderPet();
		point("pointerdown");
		point("pointermove", 105);
		point("pointermove", 100);
		point("pointerup");
		click(1);
		await Promise.resolve();
		point("pointerdown");
		point("pointerup");
		click(2);
		await waitFor(() => expect(events).toEqual(["begin", "move", "move", "end", "begin", "end"]));
	});

	it("命中区外不开始移动，按住滚轮缩放后不触发点击", async () => {
		const { events, point, click, shell, dispatch } = renderPet();
		act(() => dispatch({ type: "set-state", state: "working", actionId: "stoat_work_laptop_typing_desk_cushion" }));
		point("pointerdown", 100, 0, -1);
		point("pointerup");
		click(1);
		point("pointerdown");
		fireEvent.wheel(shell, { deltaY: 10 });
		point("pointerup");
		click(1);
		await waitFor(() => expect(events).toEqual(["begin", "wheel", "end"]));
	});

	it("右键、取消、丢失捕获和卸载均不触发点击，且只结束一次会话", async () => {
		const { events, point, click, unmount } = renderPet();
		point("pointerdown", 100, 2);
		for (const reason of ["pointercancel", "lostpointercapture"]) {
			point("pointerdown");
			point(reason);
			point("pointerup");
			click(1);
			await Promise.resolve();
		}
		point("pointerdown");
		unmount();
		await waitFor(() => expect(events).toEqual(["begin", "end", "begin", "end", "begin", "end"]));
	});

	it("renders nothing above or below the sprite, so no bubble layer is left in the window", () => {
		const bridge = installPetBridge();
		const { container, getByTestId } = render(<PetApp />);

		act(() =>
			bridge.dispatch({
				type: "set-state",
				state: "working",
				actionId: "stoat_work_laptop_typing_desk_cushion",
			}),
		);

		const root = container.firstElementChild as HTMLElement;
		expect(root.children).toHaveLength(1);
		expect(root.firstElementChild).toBe(getByTestId("pet-video-slot"));
	});

	it("shrink-wraps to the sprite instead of covering the desktop", () => {
		const { container } = render(<PetApp />);
		const root = container.firstElementChild as HTMLElement | null;
		expect(root?.className).toContain("inline-flex");
		expect(root?.className).toContain("flex-col");
		expect(root?.className).not.toContain("fixed");
		expect(root?.className).not.toContain("inset-0");
	});

	it("applies session state even when idle auto switching is disabled", () => {
		window.history.replaceState({}, "", "?autoMode=false");
		const bridge = installPetBridge();
		const { container } = render(<PetApp />);
		const root = container.firstElementChild as HTMLElement;

		expect(root.dataset.state).toBe("idle");
		act(() =>
			bridge.dispatch({
				type: "set-state",
				state: "working",
				actionId: "stoat_work_laptop_typing_desk_cushion",
			}),
		);

		expect(root.dataset.state).toBe("working");
	});
});
