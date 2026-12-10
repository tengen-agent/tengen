import type { IpcRenderer } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechInputEvent, SpeechModelState } from "../../preload/api-types/speech-input.js";

/**
 * preload → IPC → 主进程服务的合同：模型安装只能由 Renderer 显式调用触发、
 * 不接受 Renderer 提供的地址或路径，并且只服务主窗口顶层 frame。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const ipc = vi.hoisted(() => ({
	handlers: new Map<string, Handler>(),
	listeners: new Map<string, Handler>(),
}));

/** 有状态的服务 fake：用模型阶段与收到的参数表达 IPC 的可观察结果，而不是断言调用次数。 */
interface FakeSpeechService {
	sendEvent: (event: SpeechInputEvent) => void;
	modelPhase: SpeechModelState["phase"];
	preloaded: boolean;
	disposed: boolean;
	installArguments: unknown[][];
}

const service = vi.hoisted(() => ({ instance: null as FakeSpeechService | null }));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: Handler) => ipc.handlers.set(channel, handler),
		removeHandler: (channel: string) => ipc.handlers.delete(channel),
		on: (channel: string, listener: Handler) => ipc.listeners.set(channel, listener),
		removeListener: (channel: string) => ipc.listeners.delete(channel),
	},
}));

vi.mock("../speech-input/speech-input-service.js", () => ({
	SpeechInputService: class implements FakeSpeechService {
		readonly sendEvent: (event: SpeechInputEvent) => void;
		modelPhase: SpeechModelState["phase"] = "not-installed";
		preloaded = false;
		disposed = false;
		installArguments: unknown[][] = [];
		constructor(options: { sendEvent: (event: SpeechInputEvent) => void }) {
			this.sendEvent = options.sendEvent;
			service.instance = this;
		}
		private state(): SpeechModelState {
			return { supported: true, phase: this.modelPhase, modelId: "test-model", totalBytes: 100 };
		}
		async preload(): Promise<void> {
			this.preloaded = true;
		}
		async getStatus(): Promise<never> {
			throw new Error("not used");
		}
		async getModelState(): Promise<SpeechModelState> {
			return this.state();
		}
		async installModel(...args: unknown[]): Promise<SpeechModelState> {
			this.installArguments.push(args);
			this.modelPhase = "downloading";
			return this.state();
		}
		async cancelModelInstall(): Promise<SpeechModelState> {
			this.modelPhase = "not-installed";
			return this.state();
		}
		async removeModel(): Promise<SpeechModelState> {
			this.modelPhase = "not-installed";
			return this.state();
		}
		dispose(): void {
			this.disposed = true;
		}
	},
}));

const { registerSpeechInputIpc } = await import("./speech-input.js");
const { createSpeechInputApi, SPEECH_INPUT_CHANNELS } = await import("../../preload/apis/speech-input.js");

const MAIN_WEB_CONTENTS_ID = 7;

/** 主窗口 webContents fake：记录真正发往 Renderer 的消息，供事件转发断言。 */
function createWebContents() {
	const sent: Array<[string, unknown]> = [];
	return {
		id: MAIN_WEB_CONTENTS_ID,
		sent,
		isDestroyed: () => false,
		send: (channel: string, payload: unknown) => {
			sent.push([channel, payload]);
		},
	};
}

function topFrame() {
	const frame: { top: unknown } = { top: null };
	frame.top = frame;
	return frame;
}

/** 以真实 preload API 为生产者，把 invoke 路由到已注册的 ipcMain handler。 */
function createRenderer(senderId = MAIN_WEB_CONTENTS_ID, senderFrame: unknown = topFrame()) {
	const rendererListeners = new Map<string, (event: unknown, data: unknown) => void>();
	const renderer = {
		invoke: async (channel: string, ...args: unknown[]) => {
			const handler = ipc.handlers.get(channel);
			if (!handler) throw new Error(`No handler for ${channel}`);
			return handler({ sender: { id: senderId }, senderFrame }, ...args);
		},
		send: () => undefined,
		on: (channel: string, listener: (event: unknown, data: unknown) => void) =>
			rendererListeners.set(channel, listener),
		removeListener: (channel: string) => rendererListeners.delete(channel),
	};
	return {
		api: createSpeechInputApi(renderer as unknown as IpcRenderer).speechInput,
		renderer,
		dispatch: (channel: string, data: unknown) => rendererListeners.get(channel)?.({}, data),
	};
}

describe("speech input IPC", () => {
	let teardown: () => void;
	let webContents: ReturnType<typeof createWebContents>;

	beforeEach(() => {
		webContents = createWebContents();
		teardown = registerSpeechInputIpc(webContents as never);
	});

	afterEach(() => {
		teardown();
		ipc.handlers.clear();
		ipc.listeners.clear();
	});

	it("only preloads an installed model at registration and never starts a download on its own", () => {
		expect(service.instance?.preloaded).toBe(true);
		expect(service.instance?.installArguments).toEqual([]);
		expect(service.instance?.modelPhase).toBe("not-installed");
	});

	it("routes the model lifecycle from the preload API to the main-process service", async () => {
		const { api } = createRenderer();

		await expect(api.getModelState()).resolves.toMatchObject({ phase: "not-installed" });
		await expect(api.installModel()).resolves.toMatchObject({ phase: "downloading" });
		await expect(api.getModelState()).resolves.toMatchObject({ phase: "downloading" });
		await expect(api.cancelModelInstall()).resolves.toMatchObject({ phase: "not-installed" });
		await api.installModel();
		if (service.instance) service.instance.modelPhase = "ready";
		await expect(api.getModelState()).resolves.toMatchObject({ phase: "ready" });
		await expect(api.removeModel()).resolves.toMatchObject({ phase: "not-installed" });
		await expect(api.getModelState()).resolves.toMatchObject({ phase: "not-installed" });
	});

	it("ignores any URL or path a renderer tries to pass when installing", async () => {
		const { renderer } = createRenderer();

		await renderer.invoke(SPEECH_INPUT_CHANNELS.INSTALL_MODEL, "https://attacker.invalid/model", "C:/Windows");

		// 服务收到的是无参调用：Renderer 传入的地址与路径在 IPC 边界被丢弃。
		expect(service.instance?.installArguments).toEqual([[]]);
	});

	it("rejects model operations from other windows and subframes", async () => {
		const otherWindow = createRenderer(MAIN_WEB_CONTENTS_ID + 1).api;
		const subframe = createRenderer(MAIN_WEB_CONTENTS_ID, { top: topFrame() }).api;
		const mainFrame = createRenderer().api;
		if (service.instance) service.instance.modelPhase = "ready";

		await expect(otherWindow.installModel()).rejects.toThrow("Unauthorized");
		await expect(subframe.removeModel()).rejects.toThrow("Unauthorized");
		expect(service.instance?.installArguments).toEqual([]);
		await expect(mainFrame.getModelState()).resolves.toMatchObject({ phase: "ready" });
	});

	it("delivers model progress events to renderer subscribers", () => {
		const { api, dispatch } = createRenderer();
		const received: SpeechInputEvent[] = [];
		api.onEvent((event) => received.push(event));
		const progress: SpeechInputEvent = {
			type: "model",
			state: { supported: true, phase: "downloading", modelId: "test-model", totalBytes: 100, downloadedBytes: 40 },
		};

		service.instance?.sendEvent(progress);
		for (const [channel, payload] of webContents.sent) dispatch(channel, payload);

		expect(webContents.sent).toEqual([[SPEECH_INPUT_CHANNELS.EVENT, progress]]);
		expect(received).toEqual([progress]);
	});

	it("removes every handler and disposes the service on teardown", async () => {
		const { api } = createRenderer();
		teardown();
		teardown = () => undefined;

		expect(service.instance?.disposed).toBe(true);
		expect(ipc.handlers.size).toBe(0);
		expect(ipc.listeners.size).toBe(0);
		await expect(api.installModel()).rejects.toThrow("No handler");
	});
});
