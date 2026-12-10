import { describe, expect, it, vi } from "vitest";
import type { SpeechInputEvent, SpeechInputStatus, SpeechModelState } from "../../preload/api-types/speech-input.js";
import type { SpeechHostCommand, SpeechHostEvent } from "./protocol.js";
import { SpeechInputService, type SpeechModelAccess } from "./speech-input-service.js";

vi.mock("electron", () => ({ app: { isPackaged: false }, utilityProcess: { fork: vi.fn() } }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const READY_STATUS: SpeechInputStatus = {
	supported: true,
	phase: "ready",
	modelId: "test-model",
};
const MISSING_STATUS: SpeechInputStatus = { ...READY_STATUS, phase: "unavailable", errorCode: "model-missing" };
const MODEL_BASE = { supported: true, modelId: "test-model", totalBytes: 100 };

class FakeSpeechHostChild {
	readonly commands: SpeechHostCommand[] = [];
	readonly kill = vi.fn(() => {
		queueMicrotask(() => {
			for (const listener of this.exitListeners) listener(0);
		});
		return true;
	});
	readonly stdout = null;
	readonly stderr = null;
	private readonly messageListeners: Array<(message: unknown) => void> = [];
	readonly exitListeners: Array<(code: number) => void> = [];
	private readonly spawnListeners: Array<() => void> = [];

	on(
		event: "message" | "exit" | "spawn",
		listener: ((message: unknown) => void) | ((code: number) => void) | (() => void),
	): void {
		if (event === "message") this.messageListeners.push(listener as (message: unknown) => void);
		else if (event === "exit") this.exitListeners.push(listener as (code: number) => void);
		else {
			this.spawnListeners.push(listener as () => void);
			queueMicrotask(() => {
				for (const spawnListener of this.spawnListeners) spawnListener();
				this.emit({ type: "ready" });
			});
		}
	}

	postMessage(command: SpeechHostCommand): void {
		this.commands.push(command);
		if (command.type === "initialize") {
			queueMicrotask(() => {
				this.emit({ type: "initializing" });
				this.emit({ type: "initialized" });
			});
		}
		if (command.type === "start") {
			queueMicrotask(() => this.emit({ type: "started", sessionId: command.sessionId }));
		}
		if (command.type === "stop") {
			queueMicrotask(() => {
				this.emit({ type: "final", sessionId: command.sessionId, text: "完成" });
				this.emit({ type: "stopped", sessionId: command.sessionId });
			});
		}
	}

	emit(message: SpeechHostEvent): void {
		for (const listener of this.messageListeners) listener(message);
	}
}

/** 主进程模型管理器的窄 fake：保留状态订阅与磁盘状态切换，便于验证服务的编排顺序。 */
function createModelAccess(initial: SpeechInputStatus = READY_STATUS) {
	let status = initial;
	const lifecycle = { disposed: false };
	const listeners = new Set<(state: SpeechModelState) => void>();
	const emit = (state: SpeechModelState): void => {
		for (const listener of listeners) listener(state);
	};
	const access = {
		supported: true,
		modelDirectory: "C:/cache/model",
		engineEntry: "C:/cache/engine/sherpa-onnx.node",
		getStatus: vi.fn(async () => status),
		getModelState: vi.fn(
			async (): Promise<SpeechModelState> => ({
				...MODEL_BASE,
				phase: status.phase === "ready" ? "ready" : "not-installed",
			}),
		),
		install: vi.fn(async (): Promise<SpeechModelState> => {
			emit({ ...MODEL_BASE, phase: "downloading", downloadedBytes: 0 });
			status = READY_STATUS;
			const ready: SpeechModelState = { ...MODEL_BASE, phase: "ready" };
			emit(ready);
			return ready;
		}),
		cancelInstall: vi.fn(async (): Promise<SpeechModelState> => ({ ...MODEL_BASE, phase: "not-installed" })),
		remove: vi.fn(async (): Promise<SpeechModelState> => {
			status = MISSING_STATUS;
			const removed: SpeechModelState = { ...MODEL_BASE, phase: "not-installed" };
			emit(removed);
			return removed;
		}),
		onStateChange: (listener: (state: SpeechModelState) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		lifecycle,
		dispose: () => {
			lifecycle.disposed = true;
		},
	} satisfies SpeechModelAccess & { lifecycle: typeof lifecycle };
	return access;
}

async function flush(): Promise<void> {
	for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

describe("SpeechInputService", () => {
	it("preloads the recognizer before the first session", async () => {
		const child = new FakeSpeechHostChild();
		const events: SpeechInputEvent[] = [];
		const service = new SpeechInputService({
			sendEvent: (event) => events.push(event),
			forkChild: () => child,
			modelManager: createModelAccess(),
		});

		await service.preload();
		expect(child.commands.map((command) => command.type)).toEqual(["initialize"]);
		// 引擎与模型都来自用户目录的按需安装，宿主按绝对路径加载。
		expect(child.commands[0]).toMatchObject({
			type: "initialize",
			engine: "C:/cache/engine/sherpa-onnx.node",
			model: { encoder: "C:/cache/model/encoder.int8.onnx" },
		});
		expect(events.at(-1)).toMatchObject({ type: "status", status: { phase: "ready" } });

		const { sessionId } = await service.start();
		expect(child.commands.map((command) => command.type)).toEqual(["initialize", "start"]);
		await service.stop(sessionId);
		service.dispose();
	});

	it("coordinates initialization, one session, audio, final text, and stop", async () => {
		const child = new FakeSpeechHostChild();
		const events: SpeechInputEvent[] = [];
		const modelManager = createModelAccess();
		const service = new SpeechInputService({
			sendEvent: (event) => events.push(event),
			forkChild: () => child,
			modelManager,
		});

		const { sessionId } = await service.start();
		service.pushAudio(sessionId, new Float32Array([0.1, -0.1]));
		await service.stop(sessionId);

		expect(child.commands.map((command) => command.type)).toEqual(["initialize", "start", "audio", "stop"]);
		expect(events).toContainEqual({ type: "final", sessionId, text: "完成" });
		expect(events.at(-1)).toMatchObject({ type: "status", status: { phase: "ready" } });
		service.dispose();
		expect(child.kill).toHaveBeenCalledOnce();
		expect(modelManager.lifecycle.disposed).toBe(true);
	});

	it("does not start the recognizer host while the model is not installed", async () => {
		const forkedHosts: FakeSpeechHostChild[] = [];
		const forkChild = (): FakeSpeechHostChild => {
			const child = new FakeSpeechHostChild();
			forkedHosts.push(child);
			return child;
		};
		const service = new SpeechInputService({
			sendEvent: () => undefined,
			forkChild,
			modelManager: createModelAccess(MISSING_STATUS),
		});

		await service.preload();
		await expect(service.start()).rejects.toThrow("not ready");
		expect(forkedHosts).toEqual([]);
		service.dispose();
	});

	it("forwards model progress and makes voice input ready after an explicit install", async () => {
		const events: SpeechInputEvent[] = [];
		const modelManager = createModelAccess(MISSING_STATUS);
		const service = new SpeechInputService({
			sendEvent: (event) => events.push(event),
			forkChild: () => new FakeSpeechHostChild(),
			modelManager,
		});

		await expect(service.installModel()).resolves.toMatchObject({ phase: "ready" });
		await flush();

		const modelEvents = events.filter((event) => event.type === "model");
		expect(modelEvents.map((event) => event.type === "model" && event.state.phase)).toEqual(["downloading", "ready"]);
		expect(events.at(-1)).toEqual({ type: "status", status: READY_STATUS });
		await expect(service.getStatus()).resolves.toMatchObject({ phase: "ready" });
		service.dispose();
	});

	it("ends the active session and releases the host before removing the model", async () => {
		const child = new FakeSpeechHostChild();
		const events: SpeechInputEvent[] = [];
		const modelManager = createModelAccess();
		const order: string[] = [];
		child.kill.mockImplementation(() => {
			order.push("kill");
			queueMicrotask(() => {
				order.push("exit");
				for (const listener of child.exitListeners) listener(0);
			});
			return true;
		});
		const remove = modelManager.remove.getMockImplementation();
		modelManager.remove.mockImplementation(async () => {
			order.push("remove");
			if (!remove) throw new Error("missing remove implementation");
			return remove();
		});
		const service = new SpeechInputService({
			sendEvent: (event) => events.push(event),
			forkChild: () => child,
			modelManager,
		});
		const { sessionId } = await service.start();

		await expect(service.removeModel()).resolves.toMatchObject({ phase: "not-installed" });

		expect(order).toEqual(["kill", "exit", "remove"]);
		expect(events.at(-1)).toEqual({ type: "status", status: MISSING_STATUS });
		// 被结束的会话不再接受音频，也不会把旧宿主的退出当作识别失败上报。
		service.pushAudio(sessionId, new Float32Array([0.2]));
		expect(child.commands.filter((command) => command.type === "audio")).toEqual([]);
		expect(events).not.toContainEqual({ type: "error", code: "recognizer-failed" });
		service.dispose();
	});
});
