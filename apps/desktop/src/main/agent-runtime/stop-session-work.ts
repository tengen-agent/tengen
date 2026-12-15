import { CODING_AGENT_WORK_STOP_ALL } from "@tengen/coding-agent/session-extensions";
import type { RuntimeHost } from "@tengen/runtime-core";

/**
 * Cascades a user stop into the work a turn spawned but does not own.
 *
 * Subagents, workflows and background commands outlive the turn that started them by
 * design, so cancelling the turn alone would leave them running behind the stop button.
 * Best effort: a session without the Coding Agent background work extension, or one
 * that already settled, simply has nothing to stop.
 */
export async function stopSessionBackgroundWork(
	runtime: Pick<RuntimeHost, "hasSessionExtension" | "invokeSessionExtension">,
	sessionId: string,
): Promise<void> {
	try {
		if (!runtime.hasSessionExtension(sessionId, CODING_AGENT_WORK_STOP_ALL)) return;
		await runtime.invokeSessionExtension(sessionId, CODING_AGENT_WORK_STOP_ALL, undefined);
	} catch {
		// A stop must never fail on a session whose work already settled.
	}
}

type StopRuntime = Pick<
	RuntimeHost,
	| "getActiveTurnId"
	| "requestStopAtCheckpoint"
	| "subscribe"
	| "abort"
	| "hasSessionExtension"
	| "invokeSessionExtension"
>;

/** 后台命令和子代理的存活期独立于主回合。软停止等目标回合收尾，强停则同步发出取消。 */
export class SessionStopController {
	private readonly subscriptions = new Map<string, () => void>();

	constructor(private readonly runtime: StopRuntime) {}

	requestStopAtCheckpoint(sessionId: string, turnId: string): ReturnType<RuntimeHost["requestStopAtCheckpoint"]> {
		const result = this.runtime.requestStopAtCheckpoint(sessionId, turnId);
		if (result !== "requested" && result !== "already_requested") return result;
		this.forget(sessionId);
		const active = this.runtime.getActiveTurnId(sessionId);
		if (active === undefined) {
			// 在自动重试退避期停止时，失败回合已经发出了终态事件。
			void stopSessionBackgroundWork(this.runtime, sessionId);
		} else if (active === turnId) {
			const unsubscribe = this.runtime.subscribe(sessionId, (event) => {
				if (event.type === "conversation.turn.started" && event.turnId !== turnId) {
					this.forget(sessionId);
					return;
				}
				if (
					event.type !== "conversation.turn.cancelled" &&
					event.type !== "conversation.turn.failed" &&
					event.type !== "conversation.turn.completed"
				)
					return;
				if (event.turnId !== turnId) return;
				this.forget(sessionId);
				const current = this.runtime.getActiveTurnId(sessionId);
				if (current === undefined || current === turnId) void stopSessionBackgroundWork(this.runtime, sessionId);
			});
			this.subscriptions.set(sessionId, unsubscribe);
		}
		return result;
	}

	async abort(sessionId: string, turnId?: string): Promise<void> {
		// 身份检查和发起取消之间不能 await，防止把旧按钮的第二次点击转给新回合。
		if (turnId !== undefined && this.runtime.getActiveTurnId(sessionId) !== turnId) return;
		this.forget(sessionId);
		await Promise.allSettled([this.runtime.abort(sessionId), stopSessionBackgroundWork(this.runtime, sessionId)]);
	}

	forget(sessionId: string): void {
		this.subscriptions.get(sessionId)?.();
		this.subscriptions.delete(sessionId);
	}

	dispose(): void {
		for (const unsubscribe of this.subscriptions.values()) unsubscribe();
		this.subscriptions.clear();
	}
}
