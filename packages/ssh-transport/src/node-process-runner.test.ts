import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createNodeCommandProcessRunner, createNodeSshProcessRunner } from "./node-process-runner.js";

const nextChild = vi.hoisted(() => vi.fn<() => EventEmitter | undefined>());
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof childProcess>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => nextChild() ?? actual.spawn(...args),
	};
});

// 独立控制 exit、管道末尾数据和 close 的顺序。替身没有 PID，不能向系统进程发信号。
function controlledChild() {
	const signals: unknown[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(signal: unknown) {
			signals.push(signal);
			return true;
		},
	});
	nextChild.mockReturnValueOnce(child);
	onTestFinished(() => {
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		vi.useRealTimers();
	});
	const exit = (code: number | null) => {
		child.exitCode = code;
		child.signalCode = code === null ? "SIGTERM" : null;
		child.emit("exit", code, child.signalCode);
	};
	return { child, signals, exit };
}

// 用当前 Node 顶替 ssh：被测的是子进程的输出、超时与中止处理，与对端是不是 ssh 无关。
const runner = createNodeSshProcessRunner({ sshBinary: process.execPath });
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("ssh 子进程执行器", () => {
	it("不流式消费时，完整输出在结果里", async () => {
		const result = await runner.run({
			argv: ["-e", `process.stdout.write("abc"); process.stderr.write("oops"); process.exit(3)`],
		});
		expect(decode(result.stdout)).toBe("abc");
		expect(result.stderr).toBe("oops");
		expect(result.exitCode).toBe(3);
	});

	it("流式消费时不再另存一份——长驻任务的日志会让内存随运行时间无限增长", async () => {
		const chunks: string[] = [];
		const result = await runner.run({
			argv: ["-e", `process.stdout.write("abc")`],
			onStdout: (chunk) => chunks.push(decode(chunk)),
		});
		expect(chunks.join("")).toBe("abc");
		expect(result.stdout.byteLength).toBe(0);
	});

	it("流式消费的 stderr 只留尾部，够做错误分类即可", async () => {
		const result = await runner.run({
			argv: [
				"-e",
				`let i = 0; const write = () => { if (i++ < 400) { process.stderr.write("0".repeat(100)); setImmediate(write); } else process.stderr.write("TAIL"); }; write();`,
			],
			onStderr: () => {},
		});
		expect(result.stderr.endsWith("TAIL")).toBe(true);
		expect(result.stderr.length).toBeLessThan(40_000);
	});

	it("超时与主动取消分得开", async () => {
		const wait = ["-e", `setTimeout(() => {}, 30_000)`];
		const timedOut = await runner.run({ argv: wait, timeoutMs: 50 });
		expect(timedOut).toMatchObject({ aborted: true, timedOut: true });

		const controller = new AbortController();
		const pending = runner.run({ argv: wait, signal: controller.signal });
		controller.abort();
		await expect(pending).resolves.toMatchObject({ aborted: true, timedOut: false });
	});

	it.each(["signal", "timeout", "signalExit"])("主进程退出但管道仍未关闭时能结算 %s", async (reason) => {
		vi.useFakeTimers();
		const { child, exit, signals } = controlledChild();
		const controller = new AbortController();
		const local = createNodeCommandProcessRunner({
			binary: process.execPath,
			isTransportDiagnostic: (s) => s === "omit",
		});
		const pending = local.run({ argv: [], signal: controller.signal, timeoutMs: 100 });
		child.stdout.write("first");
		exit(reason === "signalExit" ? null : 0);
		child.stdout.write("-tail");
		child.stderr.write("omit\nerror");
		if (reason !== "timeout") controller.abort();
		await vi.advanceTimersByTimeAsync(100);
		controller.abort();
		const result = await Promise.race([pending, Promise.resolve(undefined)]);
		expect(result).toMatchObject({ aborted: true, timedOut: reason === "timeout", stderr: "error" });
		expect(decode(result!.stdout)).toBe("first-tail");
		expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(signals).toEqual([]);
	});

	it("先取消后退出时也能收尾，超时不覆盖原因，不再向已退出的进程发信号", async () => {
		vi.useFakeTimers();
		const { child, exit, signals } = controlledChild();
		const controller = new AbortController();
		const pending = runner.run({ argv: [], signal: controller.signal, timeoutMs: 100 });
		child.stdout.write("partial");
		controller.abort();
		await vi.advanceTimersByTimeAsync(100);
		exit(null);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(signals).toEqual(["SIGTERM"]);
		expect(await Promise.race([pending, Promise.resolve(undefined)])).toMatchObject({
			aborted: true,
			timedOut: false,
			stdout: Buffer.from("partial"),
		});
	});

	it("正常退出时仍等 close，收齐迟到的输出", async () => {
		const { child, exit, signals } = controlledChild();
		const pending = runner.run({ argv: [] });
		exit(3);
		expect(await Promise.race([pending, Promise.resolve("pending")])).toBe("pending");
		child.stdout.write("tail");
		child.stderr.write("detail");
		child.emit("close", 3);
		const result = await pending;
		expect(result).toMatchObject({ aborted: false, exitCode: 3, stderr: "detail" });
		expect(decode(result.stdout)).toBe("tail");
		expect(signals).toEqual([]);
	});

	it.runIf(process.platform !== "win32")("取消时终止整个本地 SSH 进程组，孙进程不会继续占用输出管道", async () => {
		const controller = new AbortController();
		// 组长等到后代确实收到 TERM 才以 0 退出；若终止失败，后代自行限时退出。
		// 不保存孙进程 PID，也不在清理时向可能已被复用的 PID 发信号。
		const script = `
			const { spawn } = require("node:child_process");
			process.on("SIGTERM", () => {});
			const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready"); setTimeout(() => {}, 3000)'], {
				stdio: ["ignore", "inherit", "inherit"]
			});
			child.on("exit", (_, signal) => process.exit(signal === "SIGTERM" ? 0 : 1));
		`;
		let ready!: () => void;
		const descendantStarted = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const pending = runner.run({ argv: ["-e", script], signal: controller.signal, onStdout: () => ready() });
		await descendantStarted;

		controller.abort();
		const deadline = Symbol("deadline");
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await Promise.race([
				pending,
				new Promise<typeof deadline>((resolve) => {
					deadlineTimer = setTimeout(() => resolve(deadline), 1000);
				}),
			]);
			expect(result).not.toBe(deadline);
			expect(result).toMatchObject({ aborted: true, timedOut: false, exitCode: 0 });
		} finally {
			if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
			await pending;
		}
	});
});
