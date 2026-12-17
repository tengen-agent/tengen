import type { RuntimeSessionContextDeliveryController } from "@tengen/runtime-core";
import type { HostBashExecutor } from "../host/command-execution/index.js";
import { type BashExecutionMessage, bashExecutionToText } from "../model-context/index.js";
import { CODING_AGENT_EXTENDED_MESSAGE_CONTEXT_TYPE } from "../sessions/index.js";
import type { RpcBashCapability } from "./rpc-session-capabilities.js";
import type { RpcBashResult } from "./rpc-types.js";

export interface CodingAgentRpcBashCapabilityOptions {
	readonly executor: HostBashExecutor;
	readonly readWorkingDirectory?: () => string | undefined;
	readonly readContextDeliveryController: () => RuntimeSessionContextDeliveryController;
	readonly readShellCommandPrefix: () => string | undefined;
}

/** Direct user Bash command execution with V2 context persistence and cancellation. */
export class CodingAgentRpcBashCapability implements RpcBashCapability {
	private activeController: AbortController | undefined;

	constructor(private readonly options: CodingAgentRpcBashCapabilityOptions) {}

	async execute(command: string, signal?: AbortSignal): Promise<RpcBashResult> {
		signal?.throwIfAborted();
		if (this.activeController) throw new Error("A Bash command is already running");
		const cwd = this.options.readWorkingDirectory?.();
		if (this.options.readWorkingDirectory && !cwd) throw new Error("Bash requires a session working directory");
		const delivery = this.options.readContextDeliveryController();
		const controller = new AbortController();
		this.activeController = controller;
		const abort = () => controller.abort();
		signal?.addEventListener("abort", abort, { once: true });
		const prefix = this.options.readShellCommandPrefix();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;
		try {
			const result = await this.options.executor.execute(resolvedCommand, { cwd, signal: controller.signal });
			const message: BashExecutionMessage = {
				role: "bashExecution",
				command,
				output: result.output,
				exitCode: result.exitCode,
				cancelled: result.cancelled,
				truncated: result.truncated,
				fullOutputPath: result.fullOutputPath,
				timestamp: Date.now(),
			};
			await delivery.deliver(
				[
					{
						type: CODING_AGENT_EXTENDED_MESSAGE_CONTEXT_TYPE,
						content: [{ type: "text", text: bashExecutionToText(message) }],
						modelVisible: true,
						display: true,
						metadata: { agentMessage: message },
					},
				],
				"record",
			);
			return result;
		} finally {
			signal?.removeEventListener("abort", abort);
			if (this.activeController === controller) this.activeController = undefined;
		}
	}

	abort(): void {
		this.activeController?.abort();
	}
}
