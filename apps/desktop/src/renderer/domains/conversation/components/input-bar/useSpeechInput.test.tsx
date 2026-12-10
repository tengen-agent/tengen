// @vitest-environment jsdom

import type { DesktopApi, DesktopSpeechInputApi, SpeechInputEvent, SpeechInputStatus, SpeechModelState } from "@preload/api";
import { DEFAULT_SPEECH_BUTTON_VISIBILITY, speechButtonVisibilityAtom } from "@shared/store/atoms";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 外部边界（编辑器、麦克风采集）以可观察日志表达：断言写入编辑器的文本与麦克风的开关，
 * 而不是断言内部函数被调用。
 */
const mocks = vi.hoisted(() => ({
	speechInputBuildEnabled: true,
	editor: [] as string[],
	microphone: [] as string[],
}));

vi.mock("@shared/lib/platform", () => ({ isWindows: true }));
vi.mock("@/shared/feature-flags", () => ({
	isSpeechInputBuildEnabled: () => mocks.speechInputBuildEnabled,
}));
vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: { progress?: number }) =>
			options?.progress === undefined ? key : `${key}:${options.progress}`,
	}),
}));
vi.mock("./editor/inputEditorHandle", () => ({
	replaceSpeechText: (text: string) => mocks.editor.push(`replace:${text}`),
	clearSpeechText: () => mocks.editor.push("clear"),
	focusInputEditor: () => mocks.editor.push("focus"),
}));
vi.mock("../../services/microphone-pcm-capture", () => ({
	MicrophonePcmCapture: class {
		async start(): Promise<void> {
			mocks.microphone.push("start");
		}
		async stop(): Promise<void> {
			mocks.microphone.push("stop");
		}
	},
}));
vi.mock("./InputBarToolbarButton", () => ({
	InputBarToolbarButton: ({ title, onClick, disabled }: { title: string; onClick: () => void; disabled?: boolean }) => (
		<button type="button" onClick={onClick} disabled={disabled}>
			{title}
		</button>
	),
}));
vi.mock("../SendButton", () => ({ SendButton: () => null }));
vi.mock("../ExecutionModeSelector", () => ({ ExecutionModeSelector: () => null }));
vi.mock("./ActiveActionCapsules", () => ({ ActiveActionCapsules: () => null }));

import { InputBarSpeechAction } from "./InputBarToolbar";
import { useSpeechInput } from "./useSpeechInput";

const READY_STATUS: SpeechInputStatus = {
	supported: true,
	phase: "ready",
	modelId: "test-model",
};
const MISSING_STATUS: SpeechInputStatus = {
	...READY_STATUS,
	phase: "unavailable",
	errorCode: "model-missing",
};
const MODEL_BASE = { supported: true, modelId: "test-model", totalBytes: 200 * 1024 * 1024 };
const NOT_INSTALLED: SpeechModelState = { ...MODEL_BASE, phase: "not-installed" };
const READY_MODEL: SpeechModelState = { ...MODEL_BASE, phase: "ready" };

/** preload 桥的 fake：响应可按用例配置，`requests` 记录 Renderer 实际发出的 IPC 请求。 */
interface FakeBridge {
	requests: string[];
	status: SpeechInputStatus;
	modelState: SpeechModelState;
	install: () => Promise<SpeechModelState>;
}

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

/** 与输入栏相同的接线：语音模型 hook + 工具栏麦克风按钮（含下载提示）+ 状态行。 */
function SpeechHarness(): JSX.Element {
	const input = useSpeechInput(true);
	return (
		<>
			<InputBarSpeechAction input={input} />
			<output aria-label="speech-status">{input.statusText ?? ""}</output>
		</>
	);
}

describe("useSpeechInput", () => {
	let emit: (event: SpeechInputEvent) => void;
	let bridge: FakeBridge;

	beforeEach(() => {
		localStorage.clear();
		getDefaultStore().set(speechButtonVisibilityAtom, DEFAULT_SPEECH_BUTTON_VISIBILITY);
		mocks.speechInputBuildEnabled = true;
		mocks.editor.length = 0;
		mocks.microphone.length = 0;
		const listeners = new Set<(event: SpeechInputEvent) => void>();
		emit = (event) => {
			for (const listener of listeners) listener(event);
		};
		bridge = { requests: [], status: READY_STATUS, modelState: READY_MODEL, install: async () => READY_MODEL };
		const request = (name: string): void => {
			bridge.requests.push(name);
		};
		const speechInput: DesktopSpeechInputApi = {
			getStatus: async () => {
				request("getStatus");
				return bridge.status;
			},
			start: async () => {
				request("start");
				return { sessionId: "session-1" };
			},
			pushAudio: () => undefined,
			stop: async () => request("stop"),
			cancel: async () => request("cancel"),
			getModelState: async () => {
				request("getModelState");
				return bridge.modelState;
			},
			installModel: () => {
				request("installModel");
				return bridge.install();
			},
			cancelModelInstall: async () => {
				request("cancelModelInstall");
				return NOT_INSTALLED;
			},
			removeModel: async () => {
				request("removeModel");
				return NOT_INSTALLED;
			},
			onEvent: (handler) => {
				request("onEvent");
				listeners.add(handler);
				return () => listeners.delete(handler);
			},
		};
		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: { speechInput } as unknown as DesktopApi,
		});
	});

	it("does not expose or initialize voice input in a speech-disabled build", () => {
		mocks.speechInputBuildEnabled = false;
		const { result } = renderHook(() => useSpeechInput(true));

		expect(result.current.visible).toBe(false);
		act(() => result.current.onToggle());
		expect(bridge.requests).toEqual([]);
		expect(mocks.microphone).toEqual([]);
	});

	it("hides the microphone by default when the offline speech model is not installed, and reveals it once ready", async () => {
		bridge.status = MISSING_STATUS;
		bridge.modelState = NOT_INSTALLED;
		const { result } = renderHook(() => useSpeechInput(true));

		await waitFor(() => expect(bridge.requests).toContain("getModelState"));
		expect(result.current.visible).toBe(false);

		act(() => emit({ type: "model", state: READY_MODEL }));
		expect(result.current.visible).toBe(true);

		// 设置中显式隐藏后，即使离线模型已就绪也隐藏麦克风。
		act(() => getDefaultStore().set(speechButtonVisibilityAtom, "hide"));
		expect(result.current.visible).toBe(false);
	});

	it("starts with an installed model and inserts final text", async () => {
		const { result } = renderHook(() => useSpeechInput(true));
		await waitFor(() => expect(result.current.visible).toBe(true));
		await waitFor(() => expect(result.current.title).toBe("inputBar.speech.actions.start"));

		act(() => result.current.onToggle());
		await waitFor(() => expect(mocks.microphone).toEqual(["start"]));
		expect(bridge.requests).toContain("start");

		act(() => emit({ type: "partial", sessionId: "session-1", text: "你好" }));
		act(() => emit({ type: "final", sessionId: "session-1", text: "你好世界" }));
		expect(mocks.editor).toEqual(["replace:你好", "replace:你好世界", "clear", "focus"]);
	});

	it("asks before downloading, shows progress, and records only after the next microphone click", async () => {
		const user = userEvent.setup();
		getDefaultStore().set(speechButtonVisibilityAtom, "show");
		bridge.status = MISSING_STATUS;
		bridge.modelState = NOT_INSTALLED;
		const installation = deferred<SpeechModelState>();
		bridge.install = () => installation.promise;
		render(<SpeechHarness />);

		// 未安装：麦克风可点，但只打开下载说明，不联网、不录音。
		const microphone = await screen.findByRole("button", { name: "inputBar.speech.errors.missing" });
		expect(screen.getByLabelText("speech-status").textContent).toBe("");
		await user.click(microphone);
		expect(await screen.findByRole("dialog")).toBeTruthy();
		expect(screen.getByText("speechModel.dialog.description")).toBeTruthy();
		expect(bridge.requests).not.toContain("installModel");
		expect(bridge.requests).not.toContain("start");
		expect(mocks.microphone).toEqual([]);

		// 确认下载：进度条先于主进程的任何回报出现。
		await user.click(screen.getByRole("button", { name: "speechModel.actions.download" }));
		expect(bridge.requests).toContain("installModel");
		expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");

		act(() =>
			emit({
				type: "model",
				state: { ...MODEL_BASE, phase: "downloading", downloadedBytes: MODEL_BASE.totalBytes / 2 },
			}),
		);
		expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
		expect(screen.getByLabelText("speech-status").textContent).toBe("inputBar.speech.states.downloading:50");

		// 安装完成：提示再次点击麦克风，仍不自动开始录音。
		act(() => {
			emit({ type: "model", state: READY_MODEL });
			emit({ type: "status", status: READY_STATUS });
		});
		await act(async () => installation.resolve(READY_MODEL));
		expect(screen.getByText("speechModel.dialog.readyHint")).toBeTruthy();
		expect(bridge.requests).not.toContain("start");
		expect(mocks.microphone).toEqual([]);

		await user.click(screen.getByRole("button", { name: "speechModel.dialog.close" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await user.click(screen.getByRole("button", { name: "inputBar.speech.actions.start" }));
		await waitFor(() => expect(mocks.microphone).toEqual(["start"]));
		expect(bridge.requests).toContain("start");
	});

	it("cancels a download from the prompt and offers the download again", async () => {
		const user = userEvent.setup();
		getDefaultStore().set(speechButtonVisibilityAtom, "show");
		bridge.status = MISSING_STATUS;
		bridge.modelState = NOT_INSTALLED;
		bridge.install = () => new Promise<SpeechModelState>(() => undefined);
		render(<SpeechHarness />);

		await user.click(await screen.findByRole("button", { name: "inputBar.speech.errors.missing" }));
		await user.click(await screen.findByRole("button", { name: "speechModel.actions.download" }));
		expect(screen.getByRole("progressbar")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "speechModel.actions.cancel" }));

		expect(await screen.findByRole("button", { name: "speechModel.actions.download" })).toBeTruthy();
		expect(screen.queryByRole("progressbar")).toBeNull();
		expect(bridge.requests).toContain("cancelModelInstall");
	});

	it("explains a failed download and retries it", async () => {
		const user = userEvent.setup();
		getDefaultStore().set(speechButtonVisibilityAtom, "show");
		bridge.status = MISSING_STATUS;
		bridge.modelState = NOT_INSTALLED;
		const outcomes: SpeechModelState[] = [{ ...MODEL_BASE, phase: "failed", errorCode: "network" }, READY_MODEL];
		bridge.install = async () => outcomes.shift() ?? READY_MODEL;
		render(<SpeechHarness />);

		await user.click(await screen.findByRole("button", { name: "inputBar.speech.errors.missing" }));
		await user.click(await screen.findByRole("button", { name: "speechModel.actions.download" }));

		expect(await screen.findByText("speechModel.errors.network")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "speechModel.actions.retry" }));
		expect(await screen.findByText("speechModel.dialog.readyHint")).toBeTruthy();
		expect(outcomes).toEqual([]);
	});

	it("stops capturing when the model is removed during a recording", async () => {
		const { result } = renderHook(() => useSpeechInput(true));
		await waitFor(() => expect(result.current.title).toBe("inputBar.speech.actions.start"));
		act(() => result.current.onToggle());
		await waitFor(() => expect(mocks.microphone).toEqual(["start"]));

		act(() => emit({ type: "status", status: MISSING_STATUS }));

		expect(mocks.microphone).toEqual(["start", "stop"]);
		expect(result.current.disabled).toBe(false);
		expect(result.current.title).toBe("inputBar.speech.errors.missing");
	});

	it("stops an active recording when the user hides the microphone in settings", async () => {
		const { result } = renderHook(() => useSpeechInput(true));
		await waitFor(() => expect(result.current.visible).toBe(true));
		await waitFor(() => expect(result.current.title).toBe("inputBar.speech.actions.start"));
		act(() => result.current.onToggle());
		await waitFor(() => expect(mocks.microphone).toEqual(["start"]));

		act(() => getDefaultStore().set(speechButtonVisibilityAtom, "hide"));
		await waitFor(() => expect(mocks.microphone).toEqual(["start", "stop"]));
		expect(result.current.visible).toBe(false);
	});
});
