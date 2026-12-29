import type { UserMessage } from "@tengen/ai";
import type { ContinuationPolicyContext } from "@tengen/runtime-core/kernel";
import type { CodingAgentContinuationSource } from "../../runtime-contracts/index.js";
import type { CodingAgentGoalRuntime } from "./goal-runtime.js";

export class CodingAgentGoalContinuationSource implements CodingAgentContinuationSource {
	constructor(
		private readonly runtime: CodingAgentGoalRuntime,
		private readonly now: () => number,
	) {}

	async collect(context: ContinuationPolicyContext): Promise<readonly UserMessage[]> {
		if (context.signal.aborted) return [];
		const goal = this.runtime.readState();
		if (!goal || goal.status !== "active") return [];
		this.runtime.recordContinuation();
		return [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "Continue working toward the active goal. Check what remains and take the next concrete step.",
					},
				],
				timestamp: this.now(),
			},
		];
	}
}
