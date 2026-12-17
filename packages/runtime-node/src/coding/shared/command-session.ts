import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { bindCapability, CapabilityAccessController, CapabilityHub } from "@tengen/capability-runtime";
import { RuntimeToolExecutionError, type RuntimeToolResult } from "@tengen/runtime-core/kernel";
import { CAPABILITY_ERROR_CODES, CapabilityError } from "@tengen-agent/capability-sdk";
import { FOUNDATION_COMMAND_CAPABILITIES } from "@tengen-agent/capability-sdk/foundation";
import { bindWorkspace } from "../tools/read/read-local-file.js";
import type { CommandSpawnContext } from "./command-execution-context.js";
import type { CommandToolExecutorRequest } from "./command-tool.js";
import { HostCapacity } from "./host-capacity.js";

const run = FOUNDATION_COMMAND_CAPABILITIES.RUN;
const audit = channel("tengen.runtime-node.command");
const busy = () =>
	new RuntimeToolExecutionError("Command capacity exhausted", { code: "command_busy", retryable: true });
const capacity = new HostCapacity({ active: 16, perSession: 4, queued: 64, queuedPerSession: 8 }, busy);
function denied() {
	return new RuntimeToolExecutionError("Permission denied: command is not authorized", {
		code: "command_permission_denied",
		retryable: false,
	});
}

interface Invocation {
	readonly sessionId: string;
	readonly target: CommandSpawnContext;
	readonly background: boolean;
	readonly timeout?: number;
	readonly execute: (signal: AbortSignal) => Promise<RuntimeToolResult>;
	result?: RuntimeToolResult;
	release?: () => void;
}

export type NodeCommandSession = ReturnType<typeof createNodeCommandSession>;

/** 身份、环境和执行端口均来自宿主；能力只接收最终命令，不把进程句柄或环境交给调用方。 */
export function createNodeCommandSession(options: {
	cwd: string;
	sessionId?: string;
	readSessionId?: () => string;
	remote?: boolean;
	enableBackgroundTasks?: boolean;
}) {
	const subject = randomUUID();
	// 非会话工具目录也使用独占主体，不能把未传入身份解释为跳过宿主。
	const initial = options.sessionId ?? randomUUID();
	const current = options.readSessionId ?? (() => initial);
	const workspace = options.remote ? undefined : bindWorkspace(options.cwd);
	const account = capacity.account();
	const lifetime = new AbortController();
	const calls = new AsyncLocalStorage<Invocation>();
	const hub = new CapabilityHub();
	const registration = hub.foundation.registerOwner(subject, [
		bindCapability(run, {
			async execute(input, { signal }) {
				const call = calls.getStore();
				if (
					!call ||
					call.target.command !== input.command ||
					call.target.cwd !== input.cwd ||
					call.background !== input.background ||
					call.timeout !== input.timeout
				)
					throw denied();
				// 不能让永久 watcher 堵住模型，排队超期与队满均返回可重试的忙碌错误。
				const deadline = AbortSignal.timeout(10_000);
				call.release = await account.acquire(AbortSignal.any([signal, deadline])).catch((error: unknown) => {
					if (deadline.aborted && !signal.aborted) throw busy();
					throw error;
				});
				try {
					if (!options.remote) {
						if (!workspace) throw denied();
						await workspace().catch(() => {
							throw denied();
						});
					}
					signal.throwIfAborted();
					if (current() !== call.sessionId || lifetime.signal.aborted) throw denied();
					call.result = await call.execute(signal);
				} finally {
					// 后台和可提升前台在 spawn 时取走租约，不能随工具返回提前释放。
					call.release?.();
					call.release = undefined;
				}
			},
		}),
	]);
	const controller = new CapabilityAccessController(hub, {
		constraintEvaluators: [
			{
				kind: "session-command-target",
				evaluate({ constraint, input }) {
					const call = calls.getStore();
					return (
						constraint.value === subject &&
						!!call &&
						current() === call.sessionId &&
						typeof input === "object" &&
						input !== null &&
						"cwd" in input &&
						input.cwd === options.cwd
					);
				},
			},
		],
	});
	const grant = (sessionId: string) =>
		controller.createSession({
			subject: { id: subject, sessionId },
			grants: [
				{
					capabilityId: run.id,
					constraints: [{ kind: "session-command-target", value: subject }],
				},
			],
		});
	let access = grant(initial);
	return {
		current,
		foregroundOnly: options.enableBackgroundTasks === false,
		adopt: account.adopt,
		take(target: CommandSpawnContext) {
			const call = calls.getStore();
			if (
				!call?.release ||
				call.sessionId !== current() ||
				lifetime.signal.aborted ||
				call.target.command !== target.command ||
				call.target.cwd !== target.cwd ||
				call.target.env !== target.env
			)
				throw denied();
			const release = call.release;
			call.release = undefined;
			return release;
		},
		async invoke(
			request: CommandToolExecutorRequest,
			target: CommandSpawnContext,
			timeout: number | undefined,
			execute: Invocation["execute"],
		) {
			const start = performance.now();
			const report = (decision: "allow" | "deny", reason: string) =>
				audit.publish({ subject, capabilityId: run.id, decision, reason, durationMs: performance.now() - start });
			const { signal } = request;
			const sessionId = options.sessionId === undefined && !options.readSessionId ? initial : request.sessionId;
			try {
				signal.throwIfAborted();
				if (!sessionId || sessionId !== current() || lifetime.signal.aborted || target.cwd !== options.cwd)
					throw denied();
				if (access.subject.sessionId !== sessionId) {
					access.revoke();
					access = grant(sessionId);
				}
				const background = request.input.run_in_background === true;
				const call: Invocation = { sessionId, target, background, timeout, execute };
				await calls.run(call, () =>
					access.client.invoke(
						run,
						{
							command: target.command,
							cwd: target.cwd,
							background,
							...(timeout === undefined ? {} : { timeout }),
						},
						{ signal: AbortSignal.any([signal, lifetime.signal]) },
					),
				);
				if (!call.result || sessionId !== current() || lifetime.signal.aborted) throw denied();
				report("allow", "executed");
				return call.result;
			} catch (error) {
				const cause =
					error instanceof CapabilityError && error.code === CAPABILITY_ERROR_CODES.PROVIDER_FAILED
						? error.cause
						: error;
				report(
					"deny",
					signal.aborted
						? "aborted"
						: cause instanceof RuntimeToolExecutionError
							? cause.details.code
							: "command-failed",
				);
				if (cause instanceof CapabilityError || lifetime.signal.aborted) throw denied();
				throw cause;
			}
		},
		dispose() {
			if (lifetime.signal.aborted) return;
			lifetime.abort();
			access.revoke();
			registration.dispose();
			calls.disable();
		},
	};
}
