import { Value } from "@sinclair/typebox/value";
import { Type, validateToolArguments } from "@tengen/ai";
import type {
	ModelCallFrameCompositionContext,
	RuntimeToolDefinition,
	RuntimeToolExecutionRequest,
	RuntimeToolResult,
	ToolPolicy,
} from "@tengen/runtime-core/kernel";
import type { ContributionRegistration, DynamicContributionCatalog } from "../contribution-catalog.js";
import type { CodingAgentToolInterceptor, ToolInterceptionAfterResult, ToolInterceptionContext } from "./contracts.js";

/** 物理作业已受理但尚无终态。保留本次已通过的拦截器，唤醒只运行结果阶段。 */
export class PendingToolResult extends Error {
	readonly after: ((result: RuntimeToolResult, signal: AbortSignal) => Promise<RuntimeToolResult>)[] = [];
	async finish(result: RuntimeToolResult, signal: AbortSignal) {
		for (const apply of this.after) {
			signal.throwIfAborted();
			result = await apply(result, signal);
		}
		return result;
	}
}

export function wrapRuntimeToolsWithInterceptionPipeline(
	tools: ReadonlyMap<string, RuntimeToolDefinition>,
	catalog: DynamicContributionCatalog<CodingAgentToolInterceptor>,
	frameContext?: ModelCallFrameCompositionContext,
	recheck?: ToolPolicy,
): ReadonlyMap<string, RuntimeToolDefinition> {
	return new Map(
		[...tools].map(([name, tool]) => [
			name,
			wrapRuntimeToolWithInterceptionPipeline(tool, catalog, frameContext, recheck),
		]),
	);
}

function wrapRuntimeToolWithInterceptionPipeline(
	tool: RuntimeToolDefinition,
	catalog: DynamicContributionCatalog<CodingAgentToolInterceptor>,
	frameContext: ModelCallFrameCompositionContext | undefined,
	recheck?: ToolPolicy,
): RuntimeToolDefinition {
	return {
		...tool,
		execute: (request) => executeInterceptionSnapshot(tool, request, catalog.snapshot(), frameContext, recheck),
	};
}

async function executeInterceptionSnapshot(
	tool: RuntimeToolDefinition,
	request: RuntimeToolExecutionRequest,
	interceptors: readonly ContributionRegistration<CodingAgentToolInterceptor>[],
	frameContext: ModelCallFrameCompositionContext | undefined,
	recheck?: ToolPolicy,
): Promise<RuntimeToolResult> {
	const admitted = recheck && structuredClone(request.input);
	return executeAt(0, request.input);

	async function executeAt(index: number, input: Readonly<Record<string, unknown>>): Promise<RuntimeToolResult> {
		const registration = interceptors[index];
		if (!registration) {
			// 持久化执行端已在进入产品 Hook 前授权；改参（包括原地修改）不能继承旧批准。
			if (recheck && !Value.Equal(input, admitted)) {
				const checked = await authorizeChangedInput(tool, request, input, recheck);
				return tool.execute({ ...request, input: checked });
			}
			return tool.execute({ ...request, input });
		}

		const context: ToolInterceptionContext = { tool, request, frameContext, input };
		const before = await registration.value.before?.(context);
		if (before?.block) throw new ToolInterceptionBlockedError(registration, before.block.reason);
		const effectiveInput = before?.input ?? input;
		const effectiveContext = { ...context, input: effectiveInput };
		let result: RuntimeToolResult;
		try {
			result = await executeAt(index + 1, effectiveInput);
		} catch (error) {
			if (error instanceof PendingToolResult) {
				error.after.push((result, signal) =>
					finish(result, { ...effectiveContext, request: { ...request, signal } }),
				);
				throw error;
			}
			throw await applyErrorInterceptor(registration, effectiveContext, before?.state, error);
		}
		return finish(result, effectiveContext);
		async function finish(result: RuntimeToolResult, context: ToolInterceptionContext) {
			let after: ToolInterceptionAfterResult | undefined;
			try {
				after = await registration.value.after?.({
					...context,
					result,
					state: before?.state,
				});
			} catch (error) {
				throw await applyErrorInterceptor(registration, context, before?.state, error);
			}
			if (after?.block) throw new ToolInterceptionBlockedError(registration, after.block.reason);
			return after?.result ?? result;
		}
	}
}

// onError 会把异常消息交给外部 Hook。校验器、授权服务及撤权信号的原文不得跨过这个边界。
async function authorizeChangedInput(
	tool: RuntimeToolDefinition,
	{ sessionId, turnId, signal, toolCallId }: RuntimeToolExecutionRequest,
	input: Readonly<Record<string, unknown>>,
	policy: ToolPolicy,
): Promise<Readonly<Record<string, unknown>>> {
	let checked: Readonly<Record<string, unknown>>;
	try {
		const args = structuredClone(input);
		checked =
			tool.validateInput?.(args) ??
			validateToolArguments(
				{ name: tool.name, description: tool.description, parameters: Type.Unsafe({ ...tool.inputSchema }) },
				{ type: "toolCall", id: toolCallId, name: tool.name, arguments: args },
			);
	} catch {
		throw new Error("Invalid tool input after input change");
	}
	let allowed: boolean;
	try {
		signal.throwIfAborted();
		allowed = await policy.authorize(
			{ sessionId, turnId, toolName: tool.name, input: structuredClone(checked) },
			signal,
		);
		signal.throwIfAborted();
	} catch {
		throw new Error("Tool authorization failed after input change");
	}
	if (allowed !== true) throw new Error("Tool authorization denied after input change");
	return checked;
}

async function applyErrorInterceptor(
	registration: ContributionRegistration<CodingAgentToolInterceptor>,
	context: ToolInterceptionContext,
	state: unknown,
	error: unknown,
): Promise<unknown> {
	const outcome = await registration.value.onError?.({ ...context, state, error });
	return outcome && "error" in outcome ? outcome.error : error;
}

export class ToolInterceptionBlockedError extends Error {
	readonly sourceId: string;
	readonly localId: string;

	constructor(registration: ContributionRegistration<CodingAgentToolInterceptor>, reason: string) {
		super(reason);
		this.name = "ToolInterceptionBlockedError";
		this.sourceId = registration.sourceId;
		this.localId = registration.localId;
	}
}
