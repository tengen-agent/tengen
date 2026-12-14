import { afterEach, describe, expect, it } from "vitest";
import {
	type BackgroundCommandService,
	type BackgroundCommandSnapshot,
	createBackgroundCommandService,
	createBackgroundCommandToolExecutor,
	createBashToolRegistration,
	createForegroundCommandToolExecutor,
	createShellToolRegistration,
	createTerminalOutputStreamNormalizer,
	sliceTerminalOutputTail,
} from "../../../src/coding/index.js";
import { createTestBackgroundCommandHost, createTestForegroundCommandHost } from "../../support/local-command-host.js";

type CommandName = "bash" | "shell";

const services: BackgroundCommandService[] = [];

afterEach(async () => {
	for (const service of services) service.dispose();
	await new Promise((resolve) => setTimeout(resolve, 50));
	services.length = 0;
});

function createRuntimeBackgroundService(): BackgroundCommandService {
	const service = createBackgroundCommandService(createTestBackgroundCommandHost());
	services.push(service);
	return service;
}

function createRuntimeCommandTool(
	name: CommandName,
	blockUntilSec: number,
	onNotification?: (task: BackgroundCommandSnapshot) => void,
) {
	const host = createTestForegroundCommandHost(process.cwd());
	const backgroundService = createRuntimeBackgroundService();
	if (onNotification) backgroundService.subscribeNotifications(onNotification);
	const foregroundExecutor = createForegroundCommandToolExecutor({ ...host, blockUntilSec });
	const executor = createBackgroundCommandToolExecutor({
		...host,
		backgroundService,
		foregroundExecutor,
		blockUntilSec,
	});
	return {
		backgroundService,
		tool:
			name === "bash"
				? createBashToolRegistration(process.cwd(), { executor }).tool
				: createShellToolRegistration(process.cwd(), { executor }).tool,
	};
}

function runtimeRequest(input: { command: string; timeout?: number; run_in_background?: boolean }) {
	return {
		sessionId: "session-1",
		turnId: "turn-1",
		toolCallId: "tool-call-1",
		input,
		signal: new AbortController().signal,
	};
}

function localNodeCommand(script: string): string {
	const executable = `"${process.execPath}"`;
	return `${executable} -e "${script}"`;
}

async function waitForCompletion(service: BackgroundCommandService, taskId: string): Promise<void> {
	const result = await service.wait(taskId, { maxMs: 10_000 });
	expect(result.stillRunning).toBe(false);
	await new Promise((resolve) => setTimeout(resolve, 20));
}

describe.each(["bash", "shell"] as const)("runtime %s background command", (toolName) => {
	it("runs explicitly in the background and emits one completion notification", async () => {
		const notifications: BackgroundCommandSnapshot[] = [];
		const runtime = createRuntimeCommandTool(toolName, 5, (task) => notifications.push(task));
		const result = await runtime.tool.execute(
			runtimeRequest({
				command: localNodeCommand("process.stdout.write('background-ok')"),
				run_in_background: true,
			}),
		);

		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("Command running in background with task ID: b1"),
		});
		expect(result.details).toMatchObject({ backgroundTaskId: "b1" });
		await waitForCompletion(runtime.backgroundService, "b1");
		expect(notifications).toHaveLength(1);
		expect(runtime.backgroundService.list()).toEqual(notifications);
		expect(notifications[0]).toMatchObject({ id: "b1", status: "completed", exitCode: 0, tail: "background-ok" });
	});

	it("returns quick output inline and auto-promotes a long command", async () => {
		const quickNotifications: BackgroundCommandSnapshot[] = [];
		const quick = createRuntimeCommandTool(toolName, 5, (task) => quickNotifications.push(task));
		const events: string[] = [];
		const updates: unknown[] = [];
		quick.backgroundService.subscribe((event) => events.push(event.type));
		const quickResult = await quick.tool.execute({
			...runtimeRequest({ command: localNodeCommand("process.stdout.write('inline-ok')") }),
			onUpdate: (update) => updates.push(update.content),
		});
		expect(quickResult.content).toEqual([{ type: "text", text: "inline-ok" }]);
		expect(updates).toContainEqual(quickResult.content);
		expect(quickNotifications).toEqual([]);
		expect(quick.backgroundService.list()).toEqual([]);
		expect(events).toEqual([]);
		expect(quick.backgroundService.clearFinished()).toBe(0);

		const promotedNotifications: BackgroundCommandSnapshot[] = [];
		const promoted = createRuntimeCommandTool(toolName, 0.05, (task) => promotedNotifications.push(task));
		const promotedResult = await promoted.tool.execute({
			...runtimeRequest({ command: localNodeCommand("setTimeout(() => {}, 300)") }),
		});
		expect(promotedResult.content[0]).toMatchObject({ text: expect.stringContaining("auto-promoted") });
		expect(promotedResult.details).toMatchObject({ backgroundTaskId: "b1", autoPromoted: true });
		expect(promoted.backgroundService.list()).toMatchObject([{ id: "b1", status: "running" }]);
		await waitForCompletion(promoted.backgroundService, "b1");
		expect(promotedNotifications).toHaveLength(1);
		expect(promoted.backgroundService.list()).toEqual(promotedNotifications);
	});

	it("preserves failure and truncation behavior", async () => {
		const failing = createRuntimeCommandTool(toolName, 5);
		await expect(
			failing.tool.execute(
				runtimeRequest({ command: localNodeCommand("process.stderr.write('background-failure');process.exit(2)") }),
			),
		).rejects.toThrow("background-failure");
		expect(failing.backgroundService.list()).toEqual([]);

		const truncating = createRuntimeCommandTool(toolName, 5);
		const result = await truncating.tool.execute(
			runtimeRequest({
				command: localNodeCommand("process.stdout.write(Array.from({length:2002},(_,i)=>'line-'+i).join('\\n'))"),
			}),
		);
		expect(result.details).toMatchObject({ truncation: { truncated: true, truncatedBy: "lines" } });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("line-2001") });
	});

	it("returns plain text to the model and preserves SGR styles in details.ansiOutput for quick background commands", async () => {
		const runtime = createRuntimeCommandTool(toolName, 5);
		const result = await runtime.tool.execute(
			runtimeRequest({
				command: localNodeCommand("process.stdout.write('\\u001b[1m\\u001b[46m RUN \\u001b[49m\\u001b[22m ok')"),
			}),
		);

		expect(result.content).toEqual([{ type: "text", text: " RUN  ok" }]);
		expect((result.details as { ansiOutput?: string } | undefined)?.ansiOutput).toBe(
			"\u001b[1m\u001b[46m RUN \u001b[49m\u001b[22m ok",
		);
	});
});

describe("terminal ANSI stream normalization", () => {
	it("preserves ANSI SGR split across stream chunks and strips non-SGR escapes", () => {
		const normalizer = createTerminalOutputStreamNormalizer("ansi");
		const part1 = normalizer.push("hello \u001b[3");
		const part2 = normalizer.push("2mworld\u001b[2J\u001b[39m");
		const part3 = normalizer.flush();

		expect(part1 + part2 + part3).toBe("hello \u001b[32mworld\u001b[39m");
	});

	it("drops incomplete leading SGR fragments when slicing tail buffers", () => {
		const full = "abcdef\u001b[46m RUN \u001b[49m";
		// 切点刚好落在 `\u001b` 和 `[46m` 之间，不能把 `[46m` 暴露在头部。
		const sliced = sliceTerminalOutputTail(full, "[46m RUN \u001b[49m".length);
		expect(sliced).toBe(" RUN \u001b[49m");
		expect(sliced.startsWith("[46m")).toBe(false);
	});
});
