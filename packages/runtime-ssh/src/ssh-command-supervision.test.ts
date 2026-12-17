import { type SshConnection, SshHelperClosedError } from "@tengen/ssh-transport";
import { afterEach, expect, it, vi } from "vitest";
import { createSshBackgroundCommandHost } from "./ssh-background-command-host.js";
import { createSshCodingToolEnvironment } from "./ssh-tool-environment.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const live = {
	id: "abcdef0123456789",
	command: "work",
	cwd: "/repo",
	state: "live",
	pid: 123,
	startedMs: 1,
	outputSize: 0,
};
const exited = { ...live, state: "exited", exitCode: 0 };
afterEach(() => vi.useRealTimers());

function start(reply: (method: string, params: unknown) => unknown) {
	vi.useFakeTimers();
	const calls: string[] = [];
	const events: string[] = [];
	const connection = {
		helper: async () => ({
			isClosed: false,
			async call(method: string, params: unknown) {
				calls.push(method);
				return reply(method, params);
			},
		}),
		exec: async () => {
			calls.push("unexpected-channel");
		},
	} as unknown as SshConnection;
	const process = createSshBackgroundCommandHost(connection).processOperations.spawn({
		command: live.command,
		cwd: live.cwd,
		env: {},
		onOutput: (text) => events.push(text),
		onExit: (code) => events.push(`exit:${code}`),
		onError: (error) => events.push(error.message),
	});
	return { process, calls, events };
}

it("探测期间取消不会派发命令", async () => {
	const task = start(() => live);
	task.process.stop();
	await vi.advanceTimersByTimeAsync(0);
	expect(task.calls).toEqual([]);
	expect(task.events).toEqual(["exit:undefined"]);
});

it.each([false, true])("等待原启动回执清理，超过期限不改写终态：%s", async (late) => {
	const started = deferred<typeof live>();
	const task = start((method) => (method === "proc.spawn" ? started.promise : exited));
	await vi.advanceTimersByTimeAsync(0);
	task.process.stop();
	task.process.stop();
	expect(task.events).toEqual([]);
	if (late) await vi.advanceTimersByTimeAsync(10000);
	started.resolve(live);
	await vi.advanceTimersByTimeAsync(0);
	expect(task.calls).toEqual(["proc.spawn", "proc.kill", "proc.remove"]);
	expect(task.events).toEqual([late ? expect.stringMatching(/unverifiable/) : "exit:undefined"]);
});

it("断连后只按原偏移读同一任务，不重发命令", async () => {
	const offsets: number[] = [];
	const task = start((method, params) => {
		if (method === "proc.spawn") return live;
		if (method !== "proc.read") return {};
		offsets.push((params as { offset: number }).offset);
		if (offsets.length === 2) throw new SshHelperClosedError("disconnected");
		if (offsets.length === 1) return { status: { ...live, outputSize: 3 }, data: "one", nextOffset: 3 };
		return { status: { ...exited, outputSize: 6 }, data: offsets.length === 3 ? "two" : "", nextOffset: 6 };
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(offsets).toEqual([0, 3, 3, 6]);
	expect(task.events).toEqual(["one", "two", "exit:0"]);
	expect(task.calls).toEqual(["proc.spawn", "proc.read", "proc.read", "proc.read", "proc.read", "proc.remove"]);
});

it.each(["identity", "unknown", "timeout"])("不发布错配的输出或未经确认的停止：%s", async (why) => {
	const task = start((method) => {
		if (method === "proc.spawn") return live;
		if (method === "proc.read" && why === "identity")
			return { status: { ...exited, id: "wrongtask", outputSize: 3 }, data: "bad", nextOffset: 3 };
		if (method === "proc.kill" && why === "unknown") return { ...live, state: "unverifiable" };
		return new Promise(() => {});
	});
	await vi.advanceTimersByTimeAsync(0);
	if (why !== "identity") task.process.stop();
	await vi.advanceTimersByTimeAsync(10000);
	expect(task.events).toEqual([expect.stringMatching(/unverifiable/)]);
	expect(task.calls).not.toContain("proc.remove");
});

it("补查状态时断线，恢复后仍按原任务读取", async () => {
	let first = true;
	const task = start((method) => {
		if (method === "proc.read") {
			if (first) {
				first = false;
				throw new Error("I/O");
			}
			return { status: exited, data: "", nextOffset: 0 };
		}
		if (method === "proc.status") throw new SshHelperClosedError("offline");
		return live;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(task.calls).toEqual(["proc.spawn", "proc.read", "proc.status", "proc.read", "proc.remove"]);
	expect(task.events).toEqual(["exit:0"]);
});

it("日志 I/O 出错后查原任务状态，仍存活时必须继续允许停止", async () => {
	const task = start((method) => {
		if (method === "proc.read") throw new Error("I/O");
		if (method === "proc.kill") return exited;
		return live;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(task.calls).toEqual(["proc.spawn", "proc.read", "proc.status"]);
	expect(task.events).toEqual([]);
	task.process.stop();
	await vi.advanceTimersByTimeAsync(0);
	expect(task.calls.slice(-2)).toEqual(["proc.kill", "proc.remove"]);
	expect(task.events).toEqual(["exit:undefined"]);
});

it("普通通道仅本地取消时不声称远端已退出", async () => {
	const entered = deferred<void>();
	const connection = {
		helper: async () => undefined,
		exec: async (_: string, { signal }: { signal: AbortSignal }) =>
			new Promise((_, reject) => {
				entered.resolve();
				signal.addEventListener("abort", () => reject(new Error("offline")));
			}),
	} as unknown as SshConnection;
	const end = deferred<string>();
	const handle = createSshBackgroundCommandHost(connection).processOperations.spawn({
		command: "work",
		cwd: "/repo",
		env: {},
		onOutput() {},
		onExit: () => end.resolve("killed"),
		onError: (e) => end.resolve(e.message),
	});
	await entered.promise;
	handle.stop();
	expect(await end.promise).toMatch(/unverifiable/);
});

it("失效主体不能请求 SSH 探测、执行或本机替代", async () => {
	const requests: string[] = [];
	const connection = {
		host: { id: "remote", label: "test" },
		helper: async () => {
			requests.push("helper");
		},
		exec: async () => {
			requests.push("exec");
			return { exitCode: 0 };
		},
	} as unknown as SshConnection;
	const environment = createSshCodingToolEnvironment({
		sessionId: "a",
		connection,
		remoteCwd: "/repo",
		editPathPolicy: { getRejectionReason: () => undefined },
		writePathPolicy: { getRejectionReason: () => undefined },
	});
	try {
		const bash = environment.registrations.find(({ tool }) => tool.name === "bash")?.tool;
		if (!bash) throw new Error("Missing bash");
		for (const mode of [{ timeout: 1 }, { run_in_background: true }])
			await expect(
				bash.execute({
					sessionId: "b",
					turnId: "t",
					toolCallId: "c",
					input: { command: "echo test", ...mode },
					signal: new AbortController().signal,
				}),
			).rejects.toMatchObject({ details: { code: "command_permission_denied" } });
		expect(requests).toEqual([]);
	} finally {
		environment.dispose();
	}
});
