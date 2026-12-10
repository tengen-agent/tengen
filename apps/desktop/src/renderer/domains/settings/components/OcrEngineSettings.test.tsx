// @vitest-environment jsdom
import type { DesktopOcrEngineApi, OcrEngineState } from "@preload/api";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { OcrEngineSettings } from "./OcrEngineSettings";

const paint = vi.hoisted(() => ({ finish: undefined as (() => void) | undefined }));
vi.mock("@shared/lib/committed-paint", () => ({
	waitForCommittedPaint: () => new Promise<void>((resolve) => { paint.finish = resolve; }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const missing: OcrEngineState = { supported: true, phase: "not-installed", totalBytes: 100 };

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	paint.finish = undefined;
});

it("shows progress before downloading and supports cancel, retry after failure, and removal", async () => {
	const listeners = new Set<(state: OcrEngineState) => void>();
	let complete: ((state: OcrEngineState) => void) | undefined;
	const publish = (state: OcrEngineState): OcrEngineState => {
		for (const listener of listeners) listener(state);
		complete?.(state);
		return state;
	};
	const requests: string[] = [];
	const api = {
		getState: async () => missing,
		install: () => {
			requests.push("install");
			return new Promise<OcrEngineState>((resolve) => {
				complete = resolve;
			});
		},
		cancelInstall: async () => {
			requests.push("cancel");
			return publish(missing);
		},
		remove: async () => {
			requests.push("remove");
			return publish(missing);
		},
		onStateChange: (handler) => {
			listeners.add(handler);
			return () => { listeners.delete(handler); };
		},
	} satisfies DesktopOcrEngineApi;
	vi.stubGlobal("tengen", { ocrEngine: api });
	const user = userEvent.setup();
	render(<OcrEngineSettings />);
	const installButton = await screen.findByRole("button", { name: "ocrEngine.actions.download" });
	expect(requests).toEqual([]);

	await user.click(installButton);
	expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
	expect(requests).toEqual([]);
	await user.click(screen.getByRole("button", { name: "ocrEngine.actions.cancel" }));
	await act(async () => paint.finish?.());
	expect(requests).toEqual(["cancel"]);

	await user.click(await screen.findByRole("button", { name: "ocrEngine.actions.download" }));
	await act(async () => paint.finish?.());
	await act(async () => {
		for (const listener of listeners) listener({ ...missing, phase: "downloading", downloadedBytes: 40 });
	});
	expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
	await act(async () => { publish({ ...missing, phase: "failed", errorCode: "network" }); });
	expect(screen.getByText("ocrEngine.errors.network").textContent).toBe("ocrEngine.errors.network");

	await user.click(screen.getByRole("button", { name: "ocrEngine.actions.retry" }));
	await act(async () => paint.finish?.());
	await act(async () => { publish({ ...missing, phase: "ready" }); });
	await user.click(await screen.findByRole("button", { name: "ocrEngine.actions.remove" }));
	const download = await screen.findByRole<HTMLButtonElement>("button", { name: "ocrEngine.actions.download" });
	expect(download.disabled).toBe(false);
	expect(requests).toEqual(["cancel", "install", "install", "remove"]);
});
