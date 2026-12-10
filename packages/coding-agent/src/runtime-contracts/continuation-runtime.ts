import type { UserMessage } from "@tengen/ai";
import type { ContinuationPolicyContext } from "@tengen/runtime-core/kernel";

export interface CodingAgentContinuationSource {
	collect(context: ContinuationPolicyContext): Promise<readonly UserMessage[]>;
}
