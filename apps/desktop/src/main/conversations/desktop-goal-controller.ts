import {
	CODING_AGENT_GOAL_CLEAR,
	CODING_AGENT_GOAL_CREATE,
	CODING_AGENT_GOAL_STATE_READ,
	CODING_AGENT_GOAL_UPDATE,
	type CodingAgentGoalSnapshot,
	type CodingAgentGoalState,
} from "@tengen/coding-agent/session-extensions";
import type { PromptRequest, RuntimeHost, RuntimeTurnPromptOutcome } from "@tengen/runtime-core";
import { getAppLogger } from "../logger.js";

type GoalRuntimeHost = Pick<RuntimeHost, "abort" | "continue" | "getState" | "invokeSessionExtension">;

/** Desktop 用户动作的唯一编排点；IPC 只校验并转发。 */
export class DesktopGoalController {
	constructor(
		private readonly runtime: GoalRuntimeHost,
		private readonly prompt: (sessionId: string, request: PromptRequest) => Promise<RuntimeTurnPromptOutcome>,
	) {}

	read(sessionId: string): Promise<CodingAgentGoalSnapshot> {
		return this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_STATE_READ, undefined);
	}

	async start(sessionId: string, request: PromptRequest): Promise<RuntimeTurnPromptOutcome> {
		// 目标不能附着到正在执行的普通轮次，也不能因并发发送退化成排队消息。
		if (this.runtime.getState(sessionId).isStreaming) throw new Error("Session is busy");
		const goal = await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_CREATE, {
			objective: request.text,
		});
		let outcome: RuntimeTurnPromptOutcome;
		try {
			outcome = await this.prompt(sessionId, { ...request, streamingBehavior: undefined });
		} catch (error) {
			await this.recoverStart(sessionId, goal.goalId, false);
			throw error;
		}
		if (outcome.status !== "completed") {
			await this.recoverStart(sessionId, goal.goalId, Boolean(outcome.turnId));
		}
		return outcome;
	}

	private async recoverStart(sessionId: string, goalId: string, committed: boolean): Promise<void> {
		// 不覆盖用户主动暂停、清除、替换或模型已经完成的目标。回滚失败也不能让已落盘的消息变成可重发。
		try {
			const current = await this.read(sessionId);
			if (current?.goalId !== goalId || current.status !== "active") return;
			if (committed) {
				await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_UPDATE, {
					goalId,
					status: "paused",
				});
			} else {
				await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_CLEAR, { goalId });
			}
		} catch (error) {
			getAppLogger("goal").warn("failed to recover goal after prompt", error);
		}
	}

	async pause(sessionId: string, goalId: string): Promise<CodingAgentGoalState> {
		const goal = await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_UPDATE, {
			goalId,
			status: "paused",
		});
		if (this.runtime.getState(sessionId).isStreaming) await this.runtime.abort(sessionId);
		return goal;
	}

	async resume(sessionId: string, goalId: string): Promise<CodingAgentGoalState> {
		const goal = await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_UPDATE, {
			goalId,
			status: "active",
		});
		try {
			await this.runtime.continue(sessionId);
			return goal;
		} catch (error) {
			await this.runtime
				.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_UPDATE, {
					goalId,
					status: "paused",
					statusDetail: "The session could not resume",
				})
				.catch(() => undefined);
			throw error;
		}
	}

	async clear(sessionId: string, goalId: string): Promise<null> {
		const result = await this.runtime.invokeSessionExtension(sessionId, CODING_AGENT_GOAL_CLEAR, { goalId });
		if (this.runtime.getState(sessionId).isStreaming) await this.runtime.abort(sessionId);
		return result;
	}
}
