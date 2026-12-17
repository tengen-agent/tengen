import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchDetachedProcessGroup } from "../../src/coding/host/detached-process-group.js";
import {
	createNodeBackgroundCommandHost,
	createNodeForegroundCommandHost,
} from "../../src/coding/host/local-command-host.js";

// 显式安排 shell、辅助程序与进程组的退出顺序，不能向真实 PID 发送信号。
class TestProcess extends EventEmitter {
	readonly pid = 1234;
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly signals: string[] = [];
	exitCode: number | null = null;
	signalCode = null;
	kill(signal: string) {
		this.signals.push(signal);
		return true;
	}
}

const resolveShell = () => ({ executable: "test-shell", args: [] });
let child: TestProcess;
let taskkill: TestProcess;
const launched: string[] = [];
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn(binary: string, args: string[]) {
		launched.push(args.join(" "));
		return binary === "test-shell" ? child : taskkill;
	},
}));

beforeEach(() => {
	vi.useFakeTimers();
	child = new TestProcess();
	taskkill = new TestProcess();
	launched.length = 0;
	vi.stubGlobal(
		"process",
		Object.create(process, {
			platform: { value: "win32" },
			env: { value: { SystemRoot: "C:\\Windows" } },
			kill: { value: vi.fn() },
		}),
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function posixGroup() {
	const group = { alive: true, denied: false, signals: [] as string[] };
	const kill = (pid: number, signal: string | number) => {
		if (group.denied) throw Object.assign(new Error("denied"), { code: "EPERM" });
		if (!group.alive || pid !== -child.pid) throw Object.assign(new Error("gone"), { code: "ESRCH" });
		if (typeof signal === "string") group.signals.push(signal);
		return true;
	};
	vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" }, kill: { value: kill } }));
	return group;
}

function startBackground() {
	const host = createNodeBackgroundCommandHost({ resolveShell });
	const outcomes: string[] = [];
	const task = host.processOperations.spawn({
		command: "build",
		cwd: process.cwd(),
		env: {},
		onOutput: vi.fn(),
		onDetached: () => outcomes.push("adopted"),
		onError: (error) => outcomes.push(error.message),
		onExit: () => outcomes.push("exit"),
	});
	return { task, outcomes };
}

describe("local command process ownership", () => {
	it("never starts an already cancelled command", async () => {
		const host = createNodeForegroundCommandHost({ resolveShell });
		await expect(
			host.operations.exec("check", process.cwd(), { onData: vi.fn(), signal: AbortSignal.abort() }),
		).rejects.toThrow("aborted");
		expect(launched).toEqual([]);
	});

	it("keeps the first timeout reason and waits for both taskkill and shell exit", async () => {
		const controller = new AbortController();
		const host = createNodeForegroundCommandHost({ resolveShell });
		const outcomes: string[] = [];
		const result = host.operations
			.exec("check", process.cwd(), {
				onData: (data) => outcomes.push(Buffer.from(data).toString()),
				timeout: 1,
				signal: controller.signal,
			})
			.then(
				() => outcomes.push("completed"),
				(error: Error) => outcomes.push(error.message),
			);
		await vi.advanceTimersByTimeAsync(1000);
		controller.abort();
		child.stdout.write("late output");
		child.emit("exit", null);
		child.emit("close", null);
		await vi.advanceTimersByTimeAsync(1);
		expect(outcomes).toEqual([]);
		taskkill.emit("close", 0);
		await result;
		expect(outcomes).toEqual(["timeout:1"]);
		expect(launched).toEqual(["check", "/F /T /PID 1234"]);
	});

	it("does not repeat a pending or completed stop and waits for shell exit", async () => {
		const { task, outcomes } = startBackground();
		task.stop();
		task.stop();
		taskkill.emit("close", 0);
		await vi.advanceTimersByTimeAsync(1);
		expect(outcomes).toEqual([]);
		child.emit("close", null);
		await vi.advanceTimersByTimeAsync(1);
		task.stop();
		expect(outcomes).toEqual(["exit"]);
		expect(launched).toEqual(["build", "/F /T /PID 1234"]);
	});

	it.each(["error", "nonzero"])("handles taskkill %s without abandoning the shell", async (failure) => {
		const host = createNodeForegroundCommandHost({ resolveShell });
		const controller = new AbortController();
		const result = host.operations
			.exec("check", process.cwd(), { onData: vi.fn(), signal: controller.signal })
			.catch((error: Error) => error.message);
		controller.abort();
		if (failure === "error") taskkill.emit("error", new Error("not found"));
		taskkill.emit("close", 1);
		await vi.advanceTimersByTimeAsync(1);
		expect(child.signals).toEqual(["SIGKILL"]);
		child.emit("exit", null);
		child.emit("close", null);
		expect(await result).toBe("aborted");
	});

	it("cleans up same-group survivors of a successful hard-bounded shell before returning its code", async () => {
		const group = posixGroup();
		const host = createNodeForegroundCommandHost({ resolveShell });
		const outcomes: (number | null)[] = [];
		const result = host.operations.exec("build", process.cwd(), { onData: vi.fn(), timeout: 30 });
		const finished = result.then(({ exitCode }) => outcomes.push(exitCode));
		child.exitCode = 0;
		child.emit("close", 0);
		await vi.advanceTimersByTimeAsync(100);
		expect(outcomes).toEqual([]);
		expect(group.signals).toEqual(["SIGKILL"]);
		group.alive = false;
		await vi.advanceTimersByTimeAsync(1000);
		await finished;
		expect(outcomes).toEqual([0]);
	});

	it("does not treat an inaccessible group as proof of cleanup after a successful shell exit", async () => {
		const group = posixGroup();
		const host = createNodeForegroundCommandHost({ resolveShell });
		const result = host.operations.exec("build", process.cwd(), { onData: vi.fn(), timeout: 30 });
		child.exitCode = 0;
		child.emit("close", 0);
		group.denied = true;
		await expect(result).rejects.toThrow("could not be confirmed");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not reap background processes of an unbounded user shell", async () => {
		const group = posixGroup();
		const host = createNodeForegroundCommandHost({ resolveShell });
		const result = host.operations.exec("build", process.cwd(), { onData: vi.fn() });
		child.exitCode = 0;
		child.emit("close", 0);
		expect(await result).toEqual({ exitCode: 0 });
		expect(group.signals).toEqual([]);
	});

	it.each(["alive", "missing exit", "taskkill"])("reports uncertain background cleanup once: %s", async (failure) => {
		const group = failure === "taskkill" ? undefined : posixGroup();
		const { task, outcomes } = startBackground();
		task.stop();
		if (!group) taskkill.emit("close", 1);
		if (failure !== "missing exit") child.emit("close", null);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(outcomes).toEqual([expect.stringContaining("could not be confirmed")]);
		if (group) group.alive = false;
		child.emit("close", null);
		await vi.advanceTimersByTimeAsync(1000);
		expect(outcomes).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["timeout:1", "aborted"])("keeps %s and reports unconfirmed cleanup", async (reason) => {
		const group = posixGroup();
		const host = createNodeForegroundCommandHost({ resolveShell });
		const controller = new AbortController();
		const outcomes: unknown[] = [];
		void host.operations
			.exec("build", process.cwd(), { onData: vi.fn(), timeout: 1, signal: controller.signal })
			.catch((error) => outcomes.push(error));
		if (reason === "aborted") controller.abort();
		await vi.advanceTimersByTimeAsync(1000);
		child.emit("close", null);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(outcomes).toMatchObject([
			{ message: reason, cause: { message: expect.stringContaining("could not be confirmed") } },
		]);
		expect(group.signals).toEqual(["SIGKILL"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stops a group during adoption grace and waits for it to empty without re-adopting", async () => {
		const group = posixGroup();
		const { task, outcomes } = startBackground();
		child.exitCode = 0;
		child.emit("close", 0);
		task.stop();
		await vi.advanceTimersByTimeAsync(1000);
		expect(group.signals).toEqual(["SIGKILL"]);
		expect(outcomes).toEqual([]);
		group.alive = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(outcomes).toEqual(["exit"]);
	});

	it("keeps the pipes through adoption and releases them once the group has ended", async () => {
		const processes = posixGroup();
		const host = createNodeBackgroundCommandHost({ resolveShell });
		const events: string[] = [];
		host.processOperations.spawn({
			command: "start",
			cwd: process.cwd(),
			env: {},
			onOutput: (text) => events.push(`shell: ${text}`),
			onExit: () => events.push("shell ended"),
			onError: (error) => events.push(error.message),
			onDetached: (group) =>
				group.attach({ onOutput: (text) => events.push(text), onExit: () => events.push("done") }),
		});
		child.emit("close", 0);
		await vi.advanceTimersByTimeAsync(500);
		child.stdout.write("from group");
		processes.alive = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(events).toEqual(["shell ended", "from group", "done"]);
		expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
	});

	it("stops polling and reports failure when an adopted group survives escalation", async () => {
		const processes = posixGroup();
		const outcomes: string[] = [];
		const group = watchDetachedProcessGroup(child.pid, Date.now(), { pollMs: 100 });
		group.attach({
			onExit: () => outcomes.push("exit"),
			onOutput: vi.fn(),
			onError: (error) => outcomes.push(error.message),
		});
		group.stop();
		group.stop();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(outcomes).toEqual([expect.stringContaining("could not be confirmed")]);
		expect(processes.signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not signal an ended detached group again if the group ID is reused", async () => {
		const processes = posixGroup();
		const outcomes: string[] = [];
		const group = watchDetachedProcessGroup(child.pid, Date.now(), { pollMs: 10 });
		group.attach({ onExit: () => outcomes.push("exit"), onOutput: vi.fn() });
		group.stop();
		group.stop();
		processes.alive = false;
		await vi.advanceTimersByTimeAsync(20);
		expect(outcomes).toEqual(["exit"]);
		processes.alive = true;
		group.stop();
		await vi.advanceTimersByTimeAsync(2500);
		expect(processes.signals).toEqual(["SIGTERM"]);
	});
});
