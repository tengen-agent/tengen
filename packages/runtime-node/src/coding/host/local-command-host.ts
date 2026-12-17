import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setImmediate } from "node:timers";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import type {
	BackgroundCommandHost,
	BackgroundCommandProcessOperations,
	BackgroundCommandTaskStore,
	DetachedProcessRegistry,
} from "../shared/background-command-host.js";
import type { ForegroundCommandExecutorOptions } from "../shared/foreground-command-executor.js";
import { createTerminalOutputStreamNormalizer } from "../shared/text-decoding.js";
import { createNodeTemporaryBackgroundCommandOutputStore } from "./background-command-output.js";
import {
	isProcessGroupAlive,
	isSameProcessGroup,
	probeProcessGroup,
	terminationUnconfirmed,
	watchDetachedProcessGroup,
} from "./detached-process-group.js";
import { stopCommandTree } from "./process-tree.js";

export interface NodeShellCommand {
	readonly executable: string;
	readonly args: readonly string[];
	readonly commandPrefix?: string;
}

export interface NodeForegroundCommandHostOptions {
	readonly resolveShell: () => NodeShellCommand;
	readonly environment?: () => NodeJS.ProcessEnv;
	readonly protectedDirectories?: readonly string[];
}

export interface NodeBackgroundCommandHostOptions {
	readonly resolveShell: () => NodeShellCommand;
	readonly normalizeOutput?: (value: string) => string;
	/**
	 * Where adopted process groups are remembered so a later host process can show them again.
	 * Without it they are still adopted, but forgotten when the session ends.
	 */
	readonly detachedProcessRegistry?: DetachedProcessRegistry;
	/** Keeps background task output and snapshots across host restarts; without it they live in temp files. */
	readonly taskStore?: BackgroundCommandTaskStore;
	/** How long leftover processes must outlive the shell before they are adopted. */
	readonly detachedGraceMs?: number;
	readonly detachedPollMs?: number;
}

const DEFAULT_DETACHED_GRACE_MS = 500;

export function createNodeForegroundCommandHost(
	options: NodeForegroundCommandHostOptions,
): ForegroundCommandExecutorOptions {
	return {
		operations: createForegroundOperations(options.resolveShell, options.environment),
		environment: options.environment,
		protectedDirectories: options.protectedDirectories,
		commandPrefix: options.resolveShell().commandPrefix,
	};
}

export function createNodeBackgroundCommandHost(options: NodeBackgroundCommandHostOptions): BackgroundCommandHost {
	return {
		processOperations: createBackgroundProcessOperations(options),
		outputStore: localBackgroundCommandOutputStore,
		...(options.taskStore ? { taskStore: options.taskStore } : {}),
		...(options.detachedProcessRegistry ? { detachedProcessRegistry: options.detachedProcessRegistry } : {}),
	};
}

/** shell 的 exit、管道的 close 和进程树终止回执可能以任意顺序到达。 */
function observeCommandExit(
	child: ChildProcess,
	onExit: (code: number | null) => void,
	onError: (error: Error) => void,
	policy?: "bounded" | { graceMs: number; adopt(pid: number, code: number | null): void },
): () => void {
	let finished = false;
	let acknowledgeExit: ((code: number | null) => void) | undefined;
	let grace: NodeJS.Timeout | undefined;
	const finish = (code: number | null) => {
		finished = true;
		if (acknowledgeExit) acknowledgeExit(code);
		else onExit(code);
	};
	const stop = () => {
		if (finished || acknowledgeExit) return;
		const shellExit = new Promise<number | null>((resolve) => {
			acknowledgeExit = resolve;
		});
		void stopCommandTree(child, shellExit).then(onExit, onError);
		if (grace) {
			clearTimeout(grace);
			finish(child.exitCode);
		}
	};
	const exited = (code: number | null) => {
		if (finished || grace) return;
		const pid = child.pid;
		if (acknowledgeExit || !policy || !pid || process.platform === "win32") return finish(code);
		if (policy === "bounded") {
			// 有硬期限的前台命令不能把同组后代移交给后台，独立组不属于该命令。
			const state = probeProcessGroup(pid);
			if (state === "unknown") {
				finished = true;
				return onError(terminationUnconfirmed());
			}
			if (state === "alive") stop();
			return finish(code);
		}
		if (!isProcessGroupAlive(pid)) return finish(code);
		// 只接管确实长于 shell 生命周期的进程；宽限期内仍由原命令负责取消。
		grace = setTimeout(() => {
			if (!isProcessGroupAlive(pid)) return finish(code);
			finished = true;
			policy.adopt(pid, code);
		}, policy.graceMs);
	};
	// 另一进程组可能继承管道；给已排队的输出一个事件循环，不无限等待 close。
	child.once("exit", (code) => setImmediate(() => exited(code)));
	child.once("close", exited);
	child.once("error", (error) => {
		if (finished) return;
		if (acknowledgeExit) {
			// kill 也可能触发 error。继续等待有界的退出确认，不能第二次结算。
			if (!child.pid) finish(null);
			return;
		}
		finished = true;
		clearTimeout(grace);
		onError(error);
	});
	return stop;
}

function createForegroundOperations(
	resolveShell: () => NodeShellCommand,
	readEnvironment: (() => NodeJS.ProcessEnv) | undefined,
): ForegroundCommandOperations {
	return {
		exec(command, cwd, { onData, signal, timeout, env }) {
			return new Promise((resolveExecution, rejectExecution) => {
				if (signal?.aborted) return rejectExecution(new Error("aborted"));
				if (!existsSync(cwd)) {
					rejectExecution(new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`));
					return;
				}
				const shell = resolveShell();
				const environment = { ...(env ?? readEnvironment?.() ?? process.env) };
				if (signal?.aborted) return rejectExecution(new Error("aborted"));
				const child = spawn(shell.executable, [...shell.args, command], {
					cwd,
					detached: process.platform !== "win32",
					env: environment,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				let stopReason: Error | undefined;
				let timeoutHandle: NodeJS.Timeout | undefined;
				const finish = (exitCode: number | null, error?: Error) => {
					clearTimeout(timeoutHandle);
					signal?.removeEventListener("abort", onAbort);
					child.stdout?.destroy();
					child.stderr?.destroy();
					if (stopReason && error) {
						// 前台上层按原始 message 映射取消与超时，未确认信息另附在 cause。
						console.warn(error.message);
						rejectExecution(new Error(stopReason.message, { cause: error }));
					} else if (stopReason || error) rejectExecution(stopReason ?? error);
					else resolveExecution({ exitCode });
				};
				const stop = observeCommandExit(
					child,
					finish,
					(error) => finish(null, error),
					timeout !== undefined && timeout > 0 ? "bounded" : undefined,
				);
				const cancel = (error: Error) => {
					if (stopReason) return;
					stopReason = error;
					child.stdout?.off("data", onData);
					child.stderr?.off("data", onData);
					stop();
				};
				const onAbort = () => cancel(new Error("aborted"));
				if (timeout !== undefined && timeout > 0) {
					timeoutHandle = setTimeout(() => cancel(new Error(`timeout:${timeout}`)), timeout * 1_000);
				}
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	};
}

function createBackgroundProcessOperations(
	options: NodeBackgroundCommandHostOptions,
): BackgroundCommandProcessOperations {
	return {
		spawn(request) {
			const shell = options.resolveShell();
			const child = spawn(shell.executable, [...shell.args, request.command], {
				cwd: request.cwd,
				detached: process.platform !== "win32",
				env: request.env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			const decoder = new TextDecoder();
			const streamNormalizer = options.normalizeOutput ? undefined : createTerminalOutputStreamNormalizer("ansi");
			// Output goes to the command task, then to the adopted group once the shell is gone.
			let deliverOutput = request.onOutput;
			const onData = (data: Buffer): void => {
				const decoded = decoder.decode(data, { stream: true });
				const text = streamNormalizer
					? streamNormalizer.push(decoded)
					: (options.normalizeOutput?.(decoded) ?? decoded).replaceAll("\r", "");
				if (text) deliverOutput(text);
			};
			const flushDecoded = (): void => {
				const trailingDecoded = decoder.decode();
				const text = streamNormalizer
					? streamNormalizer.push(trailingDecoded) + streamNormalizer.flush()
					: trailingDecoded
						? (options.normalizeOutput?.(trailingDecoded) ?? trailingDecoded).replaceAll("\r", "")
						: "";
				if (text) deliverOutput(text);
			};
			const cleanup = () => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			};
			const onExit = (code: number | null) => {
				flushDecoded();
				cleanup();
				request.onExit(code ?? undefined);
			};
			const onError = (error: Error) => {
				cleanup();
				request.onError(error);
			};
			const adopt = (pid: number, code: number | null) => {
				const group = watchDetachedProcessGroup(pid, Date.now(), {
					pollMs: options.detachedPollMs,
					onEnd: cleanup,
					// Keep draining inherited pipes: closing them would SIGPIPE a group that still prints.
					onRelease: () => {
						deliverOutput = () => {};
						for (const pipe of [child.stdout, child.stderr]) {
							if (pipe && "unref" in pipe && typeof pipe.unref === "function") pipe.unref();
						}
					},
				});
				deliverOutput = (text) => group.push(text);
				request.onDetached?.(group);
				request.onExit(code ?? undefined);
			};
			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);
			const detach = request.onDetached
				? { graceMs: options.detachedGraceMs ?? DEFAULT_DETACHED_GRACE_MS, adopt }
				: undefined;
			return { stop: observeCommandExit(child, onExit, onError, detach) };
		},
		async reattach(record) {
			if (process.platform === "win32") return undefined;
			if (!(await isSameProcessGroup(record.processGroupId, record.adoptedAt))) return undefined;
			return watchDetachedProcessGroup(record.processGroupId, record.adoptedAt, { pollMs: options.detachedPollMs });
		},
	};
}

const localBackgroundCommandOutputStore = createNodeTemporaryBackgroundCommandOutputStore("tengen-task");
