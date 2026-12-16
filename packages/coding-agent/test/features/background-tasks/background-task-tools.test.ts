import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BackgroundCommandProcessOperations,
	createBackgroundCommandService,
	createNodeBackgroundTaskStorage,
	createNodeTemporaryBackgroundCommandOutputStore,
	type NodeBackgroundTaskStorage,
	type SpawnBackgroundCommandProcessOptions,
} from "@tengen/runtime-node/coding";
import type {
	BackgroundCommandService,
	BackgroundCommandSnapshot,
	BackgroundCommandStopReason,
} from "@tengen/runtime-tools";
import { describe, expect, it } from "vitest";
import { CodingAgentBackgroundWorkController } from "../../../src/execution/background/work-controller.js";
import {
	createTaskOutputToolRegistration,
	createTaskStopToolRegistration,
	truncateBackgroundTaskOutputTail,
} from "../../../src/features/background-tasks/index.js";

describe("background task Tools", () => {
	it("reads incremental output, stops running tasks and preserves registration metadata", async () => {
		const fixture = createBackgroundServiceFixture();
		const outputRegistration = createTaskOutputToolRegistration({ backgroundService: fixture.service });
		const stopRegistration = createTaskStopToolRegistration({ backgroundService: fixture.service });

		expect(outputRegistration).toMatchObject({ category: "agent-control", requires: ["bg-tasks"] });
		expect(stopRegistration).toMatchObject({ category: "agent-control", requires: ["bg-tasks"] });
		const first = await outputRegistration.tool.execute(request("output", { task_id: "b1", from_start: true }));
		const second = await outputRegistration.tool.execute(request("output-2", { task_id: "b1" }));
		const stopped = await stopRegistration.tool.execute(request("stop", { task_id: "b1" }));

		expect(first.content[0]).toMatchObject({ text: expect.stringContaining("task-output-ok") });
		expect(second.content[0]).toMatchObject({ text: expect.stringContaining("no new output since last read") });
		expect(stopped.content[0]).toMatchObject({ text: expect.stringContaining("Sent kill signal to task b1") });
		expect(fixture.readStopReason()).toBe("agent");
	});

	it("rejects an unknown task", async () => {
		const { service } = createBackgroundServiceFixture();
		const tool = createTaskOutputToolRegistration({ backgroundService: service }).tool;

		await expect(tool.execute(request("missing", { task_id: "missing" }))).rejects.toThrow(
			'Background task "missing" not found.',
		);
	});

	it("keeps the tail within UTF-8 byte and line budgets", () => {
		expect(truncateBackgroundTaskOutputTail("one\ntwo\nthree", { maxLines: 2 })).toEqual({
			content: "two\nthree",
			truncated: true,
		});
		expect(truncateBackgroundTaskOutputTail("甲乙丙", { maxBytes: 6 })).toEqual({
			content: "乙丙",
			truncated: true,
		});
	});
});

describe("background task output across clearing and restarts", () => {
	it("keeps task_output working after the user clears the task and after the app restarts", async () => {
		const root = mkdtempSync(join(tmpdir(), "tengen-task-output-restart-"));
		try {
			const storage = createNodeBackgroundTaskStorage({ root });
			const first = startSessionHost(storage);
			const task = first.service.spawn({ command: "pnpm test", cwd: "/repo", env: {} });
			first.processes.get("pnpm test")?.onOutput("42 tests passed\n");
			first.processes.get("pnpm test")?.onExit(0);

			// 侧边栏「清除已结束」只整理列表，模型仍按 id 读取。
			expect(new CodingAgentBackgroundWorkController(first.service).clearFinishedTasks()).toBe(1);
			expect(first.service.list()).toEqual([]);
			const afterClear = await first.taskOutput.execute(request("read-1", { task_id: task.id }));
			expect(afterClear.content[0]).toMatchObject({
				text: expect.stringMatching(/Task b1 completed \(exit code 0\)[\s\S]*42 tests passed/),
			});
			first.service.dispose();

			// 重启后同一会话的新宿主：列表为空，但对话里的 b1 仍指向原任务。
			const second = startSessionHost(storage);
			expect(second.service.list()).toEqual([]);
			const afterRestart = await second.taskOutput.execute(
				request("read-2", { task_id: task.id, from_start: true }),
			);
			expect(afterRestart.content[0]).toMatchObject({ text: expect.stringContaining("42 tests passed") });
			expect(afterRestart.details).toMatchObject({ taskId: "b1", status: "completed", outputFile: task.outputFile });
			expect(second.service.spawn({ command: "pnpm dev", cwd: "/repo", env: {} }).id).toBe("b2");
			second.service.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function startSessionHost(storage: NodeBackgroundTaskStorage) {
	const processes = new Map<string, SpawnBackgroundCommandProcessOptions>();
	const processOperations: BackgroundCommandProcessOperations = {
		spawn(options) {
			processes.set(options.command, options);
			return { stop: () => options.onExit(undefined) };
		},
	};
	const service = createBackgroundCommandService({
		processOperations,
		outputStore: createNodeTemporaryBackgroundCommandOutputStore("tengen-task-output-test"),
		taskStore: storage.forSession("session-1"),
	});
	return { processes, service, taskOutput: createTaskOutputToolRegistration({ backgroundService: service }).tool };
}

function createBackgroundServiceFixture(): {
	readonly service: BackgroundCommandService;
	readonly readStopReason: () => BackgroundCommandStopReason | undefined;
} {
	let output = "task-output-ok";
	let stopReason: BackgroundCommandStopReason | undefined;
	const snapshot: BackgroundCommandSnapshot = {
		id: "b1",
		command: "long command",
		cwd: "C:/workspace",
		status: "running",
		outputFile: "C:/tmp/task.log",
		exitCode: undefined,
		startedAt: 1,
		tail: "task-output-ok",
	};
	const service: BackgroundCommandService = {
		spawn: () => snapshot,
		subscribe: () => () => {},
		subscribeNotifications: () => () => {},
		wait: async () => ({ stillRunning: true, snapshot }),
		get: (taskId) => (taskId === snapshot.id ? snapshot : undefined),
		list: () => [snapshot],
		clearFinished: () => 0,
		readOutput: () => {
			const value = output;
			output = "";
			return value;
		},
		stop: (_taskId, reason) => {
			stopReason = reason;
			return true;
		},
		dispose() {},
		async shutdown() {},
	};
	return { service, readStopReason: () => stopReason };
}

function request<TInput>(toolCallId: string, input: TInput) {
	return {
		sessionId: "session-1",
		turnId: "turn-1",
		toolCallId,
		input,
		signal: new AbortController().signal,
	};
}
