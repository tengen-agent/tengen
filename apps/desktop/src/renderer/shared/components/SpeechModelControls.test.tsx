// @vitest-environment jsdom
import type { SpeechModelState } from "@preload/api";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { formatSpeechModelSize, SpeechModelControls, speechModelProgressPercent } = await import(
	"./SpeechModelControls"
);

const BASE = { supported: true, modelId: "test-model", totalBytes: 167_360_920 };

/** 记录用户触发的动作序列，断言点击后实际交给调用方的意图。 */
function renderControls(state: SpeechModelState, withRemove = false) {
	const actions: Array<"install" | "cancel" | "remove"> = [];
	render(
		<SpeechModelControls
			state={state}
			onInstall={() => actions.push("install")}
			onCancel={() => actions.push("cancel")}
			{...(withRemove ? { onRemove: () => actions.push("remove") } : {})}
		/>,
	);
	return actions;
}

describe("SpeechModelControls", () => {
	it("formats the manifest size the way the download prompt describes it", () => {
		expect(formatSpeechModelSize(BASE.totalBytes)).toBe("160 MiB");
		expect(formatSpeechModelSize(1.5 * 1024 * 1024)).toBe("1.5 MiB");
		expect(speechModelProgressPercent({ ...BASE, phase: "downloading", downloadedBytes: BASE.totalBytes })).toBe(100);
	});

	it("maps each install phase to one explicit action", () => {
		const actions = renderControls({ ...BASE, phase: "not-installed" });
		fireEvent.click(screen.getByRole("button", { name: "speechModel.actions.download" }));
		expect(actions).toEqual(["install"]);
	});

	it("cancels while downloading and exposes accessible progress", () => {
		const actions = renderControls({ ...BASE, phase: "downloading", downloadedBytes: BASE.totalBytes / 4 });
		expect(screen.getByRole("progressbar", { name: "speechModel.progressLabel" }).getAttribute("aria-valuenow")).toBe(
			"25",
		);
		fireEvent.click(screen.getByRole("button", { name: "speechModel.actions.cancel" }));
		expect(actions).toEqual(["cancel"]);
	});

	it("explains a failure and retries", () => {
		const actions = renderControls({ ...BASE, phase: "failed", errorCode: "integrity" });
		expect(screen.getByText("speechModel.errors.integrity")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "speechModel.actions.retry" }));
		expect(actions).toEqual(["install"]);
	});

	it("only offers removal where the caller allows it", () => {
		renderControls({ ...BASE, phase: "ready" });
		expect(screen.queryByRole("button", { name: "speechModel.actions.remove" })).toBeNull();
	});

	it("removes a ready model when allowed", () => {
		const actions = renderControls({ ...BASE, phase: "ready" }, true);
		fireEvent.click(screen.getByRole("button", { name: "speechModel.actions.remove" }));
		expect(actions).toEqual(["remove"]);
	});
});
