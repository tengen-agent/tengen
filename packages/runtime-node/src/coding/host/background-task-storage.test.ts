import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { SpawnBackgroundCommandProcessOptions } from "../shared/background-command-host.js";
import { createBackgroundCommandService } from "../shared/background-command-lifecycle.js";
import { openNodeFileBackgroundCommandOutput } from "./background-command-output.js";
import { createNodeBackgroundTaskStorage } from "./background-task-storage.js";

it("续接只影响新绑定的任务存储，旧任务迟到输出和终态仍归原会话", () => {
	const root = mkdtempSync(join(import.meta.dirname, ".task-storage-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const storage = createNodeBackgroundTaskStorage({ root });
	let current = "first";
	const initial = storage.forSession(current, () => current);
	function start(command: string) {
		let process!: SpawnBackgroundCommandProcessOptions;
		const service = createBackgroundCommandService({
			taskStore: initial.bindCurrent?.() ?? initial,
			outputStore: { create: (id) => openNodeFileBackgroundCommandOutput(join(root, `${id}.log`), "create") },
			processOperations: {
				spawn(request) {
					process = request;
					return { stop: () => request.onExit(undefined) };
				},
			},
		});
		onTestFinished(() => service.dispose());
		service.spawn({ command, cwd: root, env: {} });
		return process;
	}
	const oldTask = start("old");
	oldTask.onOutput("before");
	current = "second";
	const newTask = start("new");
	newTask.onOutput("new output");
	newTask.onExit(0);
	oldTask.onOutput(" after");
	oldTask.onExit(1);

	for (const [sessionId, command, status, text] of [
		["first", "old", "failed", "before after"],
		["second", "new", "completed", "new output"],
	]) {
		const store = storage.forSession(sessionId);
		const outputFile = join(storage.sessionDirectory(sessionId), "b1.log");
		expect(store.list()).toMatchObject([{ id: "b1", command, status, outputFile }]);
		expect(store.readOutput(outputFile, 0)).toBe(text);
	}
});
