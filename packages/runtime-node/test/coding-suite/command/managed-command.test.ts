import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
	createBackgroundCommandService,
	createNodeBackgroundTaskStorage,
	createNodeCommandSession,
	createNodeCommandToolEnvironment,
	createNodeHostSessionCommandEnvironment,
	type SpawnBackgroundCommandProcessOptions,
} from "../../../src/coding/index.js";

it("提升后仍占槽，队满不启动，取消排队或停止任务只在确认退出后放行", async () => {
	const session = createNodeCommandSession({ cwd: process.cwd(), sessionId: "a" });
	const started: SpawnBackgroundCommandProcessOptions[] = [];
	const stopped: string[] = [];
	const service = createBackgroundCommandService({
		commandSession: session,
		processOperations: {
			spawn(options) {
				started.push(options);
				return {
					stop() {
						stopped.push(options.command);
					},
				};
			},
		},
		outputStore: {
			create(id) {
				return { path: id, read: () => "", append() {}, close() {} };
			},
		},
	});
	const environment = createNodeCommandToolEnvironment({
		cwd: process.cwd(),
		backgroundService: service,
		foregroundCommand: {
			commandSession: session,
			blockUntilSec: 0,
			operations: {
				async exec() {
					throw new Error("Unexpected direct execution");
				},
			},
		},
	});
	onTestFinished(() => {
		session.dispose();
		environment.dispose();
		for (const task of started) task.onExit(undefined);
	});
	const launch = (command: string, signal = new AbortController().signal) =>
		environment.registrations[0].tool.execute({
			sessionId: "a",
			turnId: "t",
			toolCallId: "c",
			signal,
			input: { command, run_in_background: command !== "promote" },
		});
	expect((await launch("promote")).details).toMatchObject({ autoPromoted: true, backgroundTaskId: "b1" });
	for (const command of ["one", "two", "three"]) await launch(command);
	const abort = new AbortController();
	const pending = Array.from({ length: 8 }, (_, i) => launch(`blocked${i}`, abort.signal));
	const cancelled = Promise.allSettled(pending);
	await expect(launch("overflow")).rejects.toMatchObject({ details: { code: "command_busy", retryable: true } });
	abort.abort();
	expect((await cancelled).every((result) => result.status === "rejected")).toBe(true);
	const next = launch("next");
	expect(service.stop("b1", "agent")).toBe(true);
	expect(service.stop("b1", "caller")).toBe(false);
	expect(stopped).toEqual(["promote"]);
	expect(started.map((task) => task.command)).toEqual(["promote", "one", "two", "three"]);
	started[0].onExit(undefined);
	await next;
	expect(service.get("b1")).toMatchObject({ status: "killed", endedBy: "agent" });
	expect(started.map((task) => task.command)).toEqual(["promote", "one", "two", "three", "next"]);
});

it("重连未完成前原有进程组已计入会话配额，失效记录释放槽位", async () => {
	const session = createNodeCommandSession({ cwd: process.cwd(), sessionId: "a" });
	let resume!: () => void;
	const ready = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const service = createBackgroundCommandService({
		commandSession: session,
		detachedProcessRegistry: {
			list: () =>
				[11, 12, 13, 14].map((processGroupId) => ({
					processGroupId,
					adoptedAt: 1,
					command: "old",
					cwd: process.cwd(),
					outputFile: "log",
				})),
			record() {},
			remove() {},
		},
		processOperations: {
			spawn() {
				throw new Error("unexpected spawn");
			},
			async reattach() {
				await ready;
				return undefined;
			},
		},
		outputStore: {
			create() {
				throw new Error("unexpected log");
			},
		},
	});
	onTestFinished(async () => {
		resume();
		await service.shutdown();
		session.dispose();
	});
	const abort = new AbortController();
	const invoke = () =>
		session.invoke(
			{
				sessionId: "a",
				toolName: "bash",
				toolCallId: "c",
				signal: abort.signal,
				cwd: process.cwd(),
				input: { command: "new" },
			},
			{ command: "new", cwd: process.cwd(), env: {} },
			1,
			async () => ({ content: [{ type: "text", text: "started" }] }),
		);
	const waiting = Promise.allSettled(Array.from({ length: 8 }, invoke));
	await expect(invoke()).rejects.toMatchObject({ details: { code: "command_busy" } });
	resume();
	expect((await waiting).every((result) => result.status === "fulfilled")).toBe(true);
});

function fixture() {
	const root = mkdtempSync(join(process.cwd(), ".command-"));
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	const storage = createNodeBackgroundTaskStorage({ root: join(root, "tasks") });
	let current = "owner";
	const open = () =>
		createNodeHostSessionCommandEnvironment({
			cwd,
			sessionId: current,
			readSessionId: () => current,
			taskStore: storage.forSession(current, () => current),
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});
	const host = open();
	const service = host.backgroundService;
	onTestFinished(async () => {
		await service.shutdown();
		host.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		open,
		host,
		service,
		cwd,
		switchSession() {
			current = "next";
		},
		run(
			input: { command: string; timeout?: number; run_in_background?: boolean },
			sessionId = current,
			signal = new AbortController().signal,
		) {
			return host.registrations[0].tool.execute({ sessionId, turnId: "turn", toolCallId: "call", signal, input });
		},
	};
}

it.each(["identity", "root", "disposed", "cancelled"])("禁止未授权的前台和后台副作用：%s", async (why) => {
	const { run, cwd, host, service } = fixture();
	if (why === "root") {
		renameSync(cwd, `${cwd}-old`);
		mkdirSync(cwd);
	}
	if (why === "disposed") host.dispose();
	const subject = why === "identity" ? "other" : "owner";
	const signal = why === "cancelled" ? AbortSignal.abort() : undefined;
	for (const mode of [{ timeout: 5 }, {}, { run_in_background: true }]) {
		await expect(
			run({ command: "require('fs').writeFileSync('marker','bad')", ...mode }, subject, signal),
		).rejects.toThrow();
	}
	expect(existsSync(join(cwd, "marker"))).toBe(false);
	expect(service.list()).toEqual([]);
});

it("前台与后台共用一次授权和资源预算，重开查历史不重启，审计不含命令与身份", async () => {
	const { run, service, open, cwd, switchSession } = fixture();
	const audit: unknown[] = [];
	const bus = channel("tengen.runtime-node.command");
	const collect = (value: unknown) => audit.push(value);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	const command = "process.stdout.write('secret-value')";
	expect((await run({ command, timeout: 5 })).content).toMatchObject([{ text: "secret-value" }]);
	await run({ command, run_in_background: true });
	const [{ id }] = service.list();
	expect(await service.wait(id, { maxMs: 5000 })).toMatchObject({ snapshot: { status: "completed" } });
	const next = open();
	try {
		expect(next.backgroundService.get(id)?.status).toBe("completed");
		expect(next.backgroundService.readOutput(id, { fromStart: true, advanceCursor: false })).toBe("secret-value");
		expect(next.backgroundService.list()).toEqual([]);
	} finally {
		next.dispose();
	}
	switchSession();
	expect(service.get(id)).toBeUndefined();
	expect(service.readOutput(id, { fromStart: true, advanceCursor: false })).toBe("");
	expect(service.list()).toEqual([]);
	expect(audit).toMatchObject([{ decision: "allow" }, { decision: "allow" }]);
	for (const value of ["secret-value", "owner", cwd]) expect(JSON.stringify(audit)).not.toContain(value);
});

it("启动失败没有退出码也不能返回前台成功", async () => {
	const { host, cwd } = fixture();
	const broken = createNodeHostSessionCommandEnvironment({
		cwd,
		sessionId: "owner",
		resolveShell: () => ({ executable: join(cwd, "absent"), args: [] }),
	});
	onTestFinished(() => broken.dispose());
	await expect(
		broken.registrations[0].tool.execute({
			sessionId: "owner",
			turnId: "t",
			toolCallId: "c",
			signal: new AbortController().signal,
			input: { command: "test" },
		}),
	).rejects.toThrow(/Failed to spawn/);
	expect(host.backgroundService.list()).toEqual([]);
});
