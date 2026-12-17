import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BackgroundCommandProcessOperations,
	type BackgroundCommandService,
	createBackgroundCommandService,
	createNodeBackgroundTaskStorage,
	createNodeDetachedProcessRegistry,
	createNodeTemporaryBackgroundCommandOutputStore,
	type SpawnBackgroundCommandProcessOptions,
} from "../../../src/coding/index.js";

class ControlledProcessOperations implements BackgroundCommandProcessOperations {
	readonly processes = new Map<string, SpawnBackgroundCommandProcessOptions>();

	spawn(options: SpawnBackgroundCommandProcessOptions) {
		this.processes.set(options.command, options);
		return { stop: () => options.onExit(undefined) };
	}

	output(command: string, text: string): void {
		this.get(command).onOutput(text);
	}

	exit(command: string, exitCode: number): void {
		this.get(command).onExit(exitCode);
	}

	private get(command: string): SpawnBackgroundCommandProcessOptions {
		const process = this.processes.get(command);
		if (!process) throw new Error(`Process not found: ${command}`);
		return process;
	}
}

const directories: string[] = [];
const services: BackgroundCommandService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createStorage() {
	const root = mkdtempSync(join(tmpdir(), "tengen-background-tasks-"));
	directories.push(root);
	return createNodeBackgroundTaskStorage({ root });
}

/** One host process of a session: a fresh service over the same durable storage. */
function startHost(storage: ReturnType<typeof createStorage>, sessionId = "session-a") {
	const processOperations = new ControlledProcessOperations();
	const service = createBackgroundCommandService({
		processOperations,
		outputStore: createNodeTemporaryBackgroundCommandOutputStore("tengen-task-test"),
		taskStore: storage.forSession(sessionId),
	});
	services.push(service);
	return { processOperations, service };
}

describe("durable background tasks", () => {
	it("续接后新任务进入新目录，旧前台提升和进程组仍归启动会话", async () => {
		const storage = createStorage();
		let current = "a";
		const processes = new ControlledProcessOperations();
		const filePath = join(storage.sessionDirectory("a"), "registry");
		const registry = (sessionId: string) => createNodeDetachedProcessRegistry({ filePath, sessionId });
		const service = createBackgroundCommandService({
			processOperations: processes,
			outputStore: createNodeTemporaryBackgroundCommandOutputStore("tengen-task-test"),
			taskStore: storage.forSession(current, () => current),
			detachedProcessRegistry: createNodeDetachedProcessRegistry({
				filePath,
				sessionId: current,
				readSessionId: () => current,
			}),
		});
		services.push(service);
		const old = service.spawn({ command: "first", cwd: "/repo", env: {}, notifyOnlyIfPromoted: true });
		current = "b";
		const next = service.spawn({ command: "second", cwd: "/repo", env: {} });
		processes.output("second", "new output");
		const promoted = await service.wait(old.id, { maxMs: 0 });
		expect(promoted.snapshot.outputFile).toBe(join(storage.sessionDirectory("a"), "b1.log"));
		const exits: Array<() => void> = [];
		const detach = (command: string, processGroupId: number) => {
			processes.processes.get(command)?.onDetached?.({
				processGroupId,
				adoptedAt: 1,
				attach(listener) {
					exits.push(listener.onExit);
				},
				release() {},
				stop() {},
			});
			processes.exit(command, 0);
		};
		current = "c";
		detach("first", 101);
		detach("second", 102);
		expect(next.outputFile).toBe(join(storage.sessionDirectory("b"), "b2.log"));
		expect(readFileSync(next.outputFile, "utf8")).toBe("new output");
		expect(storage.forSession("a").list()).toMatchObject([{ id: "b1", status: "completed" }, { id: "b3" }]);
		expect(storage.forSession("b").list()).toMatchObject([{ id: "b2", status: "completed" }, { id: "b4" }]);
		expect(registry("a").list()).toMatchObject([{ taskId: "b3", processGroupId: 101 }]);
		expect(registry("b").list()).toMatchObject([{ taskId: "b4", processGroupId: 102 }]);
		for (const exit of exits) exit();
		expect(registry("a").list()).toEqual([]);
		expect(registry("b").list()).toEqual([]);
		expect(storage.forSession("c").list()).toEqual([]);
	});

	it("keeps a finished task readable by its id after the host restarts", async () => {
		const storage = createStorage();
		const first = startHost(storage);
		const task = first.service.spawn({ command: "npm test", cwd: "/repo", env: {}, toolCallId: "call-1" });
		first.processOperations.output("npm test", "1 passing\n");
		first.processOperations.exit("npm test", 0);
		await first.service.wait(task.id, { maxMs: 0 });
		expect(task.outputFile.startsWith(storage.sessionDirectory("session-a"))).toBe(true);
		first.service.dispose();

		const second = startHost(storage);
		expect(second.service.list()).toEqual([]);
		expect(second.service.get(task.id)).toMatchObject({
			id: "b1",
			command: "npm test",
			status: "completed",
			exitCode: 0,
			toolCallId: "call-1",
			outputFile: task.outputFile,
		});
		expect(second.service.readOutput(task.id, { fromStart: false, advanceCursor: true })).toBe("1 passing\n");
		expect(second.service.readOutput(task.id, { fromStart: false, advanceCursor: true })).toBe("");
		expect(second.service.readOutput(task.id, { fromStart: true, advanceCursor: false })).toBe("1 passing\n");

		const next = second.service.spawn({ command: "npm run dev", cwd: "/repo", env: {} });
		expect(next.id).toBe("b2");
	});

	it("records a task that was still running when its host went away as stopped", () => {
		const storage = createStorage();
		const first = startHost(storage);
		const task = first.service.spawn({ command: "npm run dev", cwd: "/repo", env: {} });
		first.processOperations.output("npm run dev", "ready on :3000\n");
		// The host process dies without finishing the task, so the record still says running.

		const second = startHost(storage);
		expect(second.service.get(task.id)).toMatchObject({ status: "killed", endedBy: "dispose" });
		expect(second.service.readOutput(task.id, { fromStart: true, advanceCursor: false })).toBe("ready on :3000\n");
		expect(startHost(storage).service.get(task.id)).toMatchObject({ status: "killed" });
	});

	it("moves a promoted foreground command into the store but leaves short foreground commands in temp", async () => {
		const storage = createStorage();
		const { processOperations, service } = startHost(storage);
		const sessionDirectory = storage.sessionDirectory("session-a");

		const quick = service.spawn({ command: "git status", cwd: "/repo", env: {}, notifyOnlyIfPromoted: true });
		processOperations.output("git status", "clean\n");
		processOperations.exit("git status", 0);
		expect(await service.wait(quick.id, { maxMs: 0 })).toMatchObject({ inlineOutput: "clean\n" });
		expect(existsSync(sessionDirectory)).toBe(false);
		rmSync(quick.outputFile, { force: true });

		const slow = service.spawn({ command: "pnpm build", cwd: "/repo", env: {}, notifyOnlyIfPromoted: true });
		const temporaryFile = slow.outputFile;
		processOperations.output("pnpm build", "compiling\n");
		const promoted = await service.wait(slow.id, { maxMs: 0 });
		expect(promoted.stillRunning).toBe(true);
		expect(promoted.snapshot.outputFile.startsWith(sessionDirectory)).toBe(true);
		expect(existsSync(temporaryFile)).toBe(false);

		processOperations.output("pnpm build", "done\n");
		processOperations.exit("pnpm build", 0);
		expect(readFileSync(promoted.snapshot.outputFile, "utf8")).toBe("compiling\ndone\n");
		expect(readdirSync(sessionDirectory).sort()).toEqual([`${slow.id}.json`, `${slow.id}.log`]);
		expect(startHost(storage).service.get(slow.id)).toMatchObject({ status: "completed", exitCode: 0 });
	});

	it("clears tasks only from the list; their output stays readable", () => {
		const storage = createStorage();
		const { processOperations, service } = startHost(storage);
		const task = service.spawn({ command: "lint", cwd: "/repo", env: {} });
		processOperations.output("lint", "0 problems\n");
		expect(service.readOutput(task.id, { fromStart: false, advanceCursor: true })).toBe("0 problems\n");
		processOperations.exit("lint", 0);

		expect(service.clearFinished()).toBe(1);
		expect(service.list()).toEqual([]);
		expect(service.get(task.id)).toMatchObject({ status: "completed" });
		expect(service.readOutput(task.id, { fromStart: false, advanceCursor: true })).toBe("");
		expect(service.readOutput(task.id, { fromStart: true, advanceCursor: false })).toBe("0 problems\n");
		expect(service.stop(task.id, "agent")).toBe(false);
		expect(service.clearFinished()).toBe(0);
	});

	it("keeps sessions apart and deletes a session's tasks with the session", async () => {
		const storage = createStorage();
		const a = startHost(storage, "session-a");
		a.service.spawn({ command: "a", cwd: "/", env: {} });
		a.processOperations.exit("a", 0);

		expect(startHost(storage, "session-b").service.get("b1")).toBeUndefined();
		await storage.deleteSessionArtifacts("session-a");
		expect(existsSync(storage.sessionDirectory("session-a"))).toBe(false);
		expect(startHost(storage, "session-a").service.get("b1")).toBeUndefined();
	});

	it("skips unreadable records and keeps the id sequence past them", () => {
		const storage = createStorage();
		const first = startHost(storage);
		first.service.spawn({ command: "one", cwd: "/", env: {} });
		first.processOperations.exit("one", 0);
		const directory = storage.sessionDirectory("session-a");
		writeFileSync(join(directory, "b7.json"), "{ not json");
		writeFileSync(join(directory, "b8.json"), JSON.stringify({ version: 99, task: {} }));

		const second = startHost(storage);
		expect(second.service.get("b1")).toMatchObject({ command: "one" });
		expect(second.service.get("b7")).toBeUndefined();
		expect(second.service.spawn({ command: "two", cwd: "/", env: {} }).id).toBe("b2");
	});

	it("keeps clearing, reading and id allocation working without a task store", () => {
		const processOperations = new ControlledProcessOperations();
		const service = createBackgroundCommandService({
			processOperations,
			outputStore: createNodeTemporaryBackgroundCommandOutputStore("tengen-task-test"),
		});
		services.push(service);
		const task = service.spawn({ command: "echo", cwd: "/", env: {} });
		processOperations.output("echo", "hi\n");
		processOperations.exit("echo", 0);
		expect(service.clearFinished()).toBe(1);
		expect(service.readOutput(task.id, { fromStart: true, advanceCursor: false })).toBe("hi\n");
		rmSync(task.outputFile, { force: true });
	});
});
