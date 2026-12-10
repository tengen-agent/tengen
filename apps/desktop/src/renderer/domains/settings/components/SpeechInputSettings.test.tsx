// @vitest-environment jsdom
/**
 * 设置 → 环境 → 语音输入：查看离线语音模型状态，下载、取消、重试与移除。
 */
import type { DesktopApi, DesktopSpeechInputApi, SpeechInputEvent, SpeechModelState } from "@preload/api";
import {
	DEFAULT_SPEECH_BUTTON_VISIBILITY,
	SPEECH_BUTTON_VISIBILITY_STORAGE_KEY,
	speechButtonVisibilityAtom,
} from "@shared/store/atoms";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ speechEnabled: true }));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@shared/lib/platform", () => ({ isWindows: true }));
vi.mock("@/shared/feature-flags", () => ({ isSpeechInputBuildEnabled: () => flags.speechEnabled }));

const { SpeechInputSettings } = await import("./SpeechInputSettings");

const MODEL_BASE = { supported: true, modelId: "test-model", totalBytes: 100 };
const NOT_INSTALLED: SpeechModelState = { ...MODEL_BASE, phase: "not-installed" };
const READY_MODEL: SpeechModelState = { ...MODEL_BASE, phase: "ready" };

/**
 * 记录渲染进程发往主进程的语音请求；`modelStates` 与 `removeFailures` 依次决定主进程的应答，
 * 测试据此断言「打开页面不联网」「点击才下载」等用户可观察的边界行为。
 */
function createFakeSpeechInput() {
	const listeners = new Set<(event: SpeechInputEvent) => void>();
	const requests: string[] = [];
	const modelStates: SpeechModelState[] = [];
	const removeFailures: Error[] = [];
	const unused = async (): Promise<never> => {
		throw new Error("unexpected speech recognition request");
	};
	const api: DesktopSpeechInputApi = {
		getStatus: unused,
		start: unused,
		pushAudio: () => undefined,
		stop: unused,
		cancel: unused,
		getModelState: async () => {
			requests.push("getModelState");
			return modelStates.shift() ?? NOT_INSTALLED;
		},
		installModel: () => {
			requests.push("installModel");
			// 下载保持进行中，进度由 model 事件推进。
			return new Promise<SpeechModelState>(() => undefined);
		},
		cancelModelInstall: async () => {
			requests.push("cancelModelInstall");
			return NOT_INSTALLED;
		},
		removeModel: async () => {
			requests.push("removeModel");
			const failure = removeFailures.shift();
			if (failure) throw failure;
			return NOT_INSTALLED;
		},
		onEvent: (handler) => {
			requests.push("subscribe");
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
	};
	const emit = (event: SpeechInputEvent): void => {
		for (const listener of listeners) listener(event);
	};
	return { api, requests, modelStates, removeFailures, emit };
}

describe("SpeechInputSettings", () => {
	let fake: ReturnType<typeof createFakeSpeechInput>;

	beforeEach(() => {
		localStorage.clear();
		getDefaultStore().set(speechButtonVisibilityAtom, DEFAULT_SPEECH_BUTTON_VISIBILITY);
		flags.speechEnabled = true;
		fake = createFakeSpeechInput();
		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: { speechInput: fake.api } as unknown as DesktopApi,
		});
	});

	it("downloads on request, shows progress, then removes the installed model", async () => {
		const user = userEvent.setup();
		render(<SpeechInputSettings />);

		expect(await screen.findByText("speechModel.states.notInstalled")).toBeTruthy();
		// 打开设置页只读取本地状态，不会开始下载。
		expect(fake.requests).toEqual(["subscribe", "getModelState"]);

		await user.click(screen.getByRole("button", { name: "speechModel.actions.download" }));
		expect(fake.requests).toEqual(["subscribe", "getModelState", "installModel"]);
		expect(screen.getByRole("progressbar")).toBeTruthy();

		act(() => fake.emit({ type: "model", state: { ...MODEL_BASE, phase: "downloading", downloadedBytes: 25 } }));
		expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");

		act(() => fake.emit({ type: "model", state: READY_MODEL }));
		expect(screen.getByText("speechModel.states.ready")).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "speechModel.actions.remove" }));
		expect(await screen.findByRole("button", { name: "speechModel.actions.download" })).toBeTruthy();
		expect(fake.requests).toEqual(["subscribe", "getModelState", "installModel", "removeModel"]);
	});

	it("offers a re-download for a damaged model and reports a failed removal", async () => {
		const user = userEvent.setup();
		fake.modelStates.push({ ...NOT_INSTALLED, damaged: true });
		render(<SpeechInputSettings />);

		expect(await screen.findByText("speechModel.states.damaged")).toBeTruthy();
		expect(screen.getByRole("button", { name: "speechModel.actions.redownload" })).toBeTruthy();

		act(() => fake.emit({ type: "model", state: READY_MODEL }));
		fake.removeFailures.push(new Error("EBUSY"));
		fake.modelStates.push(READY_MODEL);
		await user.click(screen.getByRole("button", { name: "speechModel.actions.remove" }));

		expect((await screen.findByRole("alert")).textContent).toBe("speechModel.errors.action");
		expect(screen.getByText("speechModel.states.ready")).toBeTruthy();
		// 移除失败后重新读取主进程的实际状态，而不是保留乐观结果。
		expect(fake.requests.slice(-2)).toEqual(["removeModel", "getModelState"]);
	});

	it("defaults microphone button switch to off when not installed, turns on when ready, and persists manual toggle", async () => {
		const user = userEvent.setup();
		render(<SpeechInputSettings />);

		const toggle = await screen.findByRole("switch", { name: "speechModel.showInInputBar.title" });
		expect(toggle.getAttribute("aria-checked")).toBe("false");

		// 模型就绪后，默认 auto 策略自动变为开启。
		act(() => fake.emit({ type: "model", state: READY_MODEL }));
		expect(toggle.getAttribute("aria-checked")).toBe("true");

		// 用户手动关闭后持久化为 hide。
		await user.click(toggle);
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(getDefaultStore().get(speechButtonVisibilityAtom)).toBe("hide");
		expect(localStorage.getItem(SPEECH_BUTTON_VISIBILITY_STORAGE_KEY)).toBe("hide");

		// 模型就绪时重新打开恢复 auto，避免后续移除模型后仍然强显。
		await user.click(toggle);
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(getDefaultStore().get(speechButtonVisibilityAtom)).toBe("auto");
	});

	it("renders nothing and makes no IPC calls when the build disables speech input", () => {
		flags.speechEnabled = false;
		const { container } = render(<SpeechInputSettings />);

		expect(container.textContent).toBe("");
		expect(fake.requests).toEqual([]);
	});
});
