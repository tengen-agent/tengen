import type { StreamFunction } from "@tengen/ai";
import type {
	RuntimeHostSessionAssembly,
	RuntimeModelRuntime,
	RuntimeSessionCreateRequest,
	RuntimeSessionInputQueueMode,
} from "@tengen/runtime-core";
import {
	projectConversationDocumentHistory,
	selectConversationDocumentMessages,
} from "@tengen/runtime-core/conversation";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { DurableChildPolicy } from "./children/index.js";
import { type DurableForkDirectory, forkSession } from "./fork.js";
import type { DurableOperations } from "./operation.js";
import type { DurableProduct } from "./product.js";
import type { DurableControl } from "./queue-control.js";
import type { DurableSession } from "./session.js";

/** 由可信组合根提供。revision 覆盖授权上限、工具实现、模型端点及身份代次，不含凭证。 */
export interface DurableHostBinding {
	readonly sessionId: string;
	readonly agentId: string;
	readonly cwd: string;
	readonly revision: string;
	readonly read: RuntimeToolDefinition;
	readonly product?: DurableProduct;
	readonly children?: DurableChildPolicy;
	readonly operations?: DurableOperations;
	attachControl?(control: DurableControl): void;
	readonly model: RuntimeModelRuntime;
	readonly stream: StreamFunction;
	dispose(): Promise<void>;
}

export interface DurableBackendOptions {
	readonly directory: string;
	readonly forks?: DurableForkDirectory;
	bind(request: RuntimeSessionCreateRequest): Promise<DurableHostBinding>;
}

export function unsupported(operation: string): never {
	throw new Error(`Unsupported isolated Durable operation: ${operation}`);
}

export class InputModes {
	steering: RuntimeSessionInputQueueMode = "one-at-a-time";
	followUp: RuntimeSessionInputQueueMode = "one-at-a-time";
}

export function assemble(session: DurableSession, dispose: () => Promise<void>): RuntimeHostSessionAssembly {
	const { binding, projection, modes, events } = session;
	const { sessionId, agentId, model, cwd, read } = binding;
	const messages = () => selectConversationDocumentMessages(projection.document);
	return {
		lifecycle: { sessionId, agentId, sessionPath: session.branchPath ?? session.path, dispose },
		workspaceView: { readWorkingDirectory: () => cwd },
		configurationController: {
			setSteeringMode(mode) {
				modes.steering = mode;
			},
			setFollowUpMode(mode) {
				modes.followUp = mode;
			},
		},
		modelView: model,
		modelController: {
			modelRestoration: "backend",
			selectModel: (key, strategy) => session.selectModel(key, strategy),
			setThinkingLevel: (level) => model.setThinkingLevel(level),
			refreshAuth: (token) => model.refreshAuth(token),
		},
		executionController: {
			isBusy: () => session.busy,
			reconfigure(update) {
				if (update.sessionId !== sessionId || update.mode !== "sandbox") unsupported("execution mode");
			},
		},
		historyReader: { readHistory: () => projectConversationDocumentHistory(projection.document) },
		conversationView: { readDocument: () => projection.document },
		historyController: {
			setName: (name) => session.rename(name),
			// 跨库分叉与可变树尚无等价的持久化合同；绝不能路由到 JSONL。
			navigateForEdit: async () => unsupported("edit"),
			switchBranch: async () => unsupported("switch branch"),
			appendBranchSummary: async () => unsupported("branch summary"),
			deleteMessage: async () => unsupported("delete"),
			replaceLastUserMessage: async () => unsupported("replace"),
			forkSession: (entryId) => forkSession(session, entryId),
		},
		corePorts: {
			turnControl: session,
			eventStream: events,
			stateReader: {
				readMessages: messages,
				readState: () => ({
					model: model.readCurrentModel(),
					thinkingLevel: model.readThinkingLevel(),
					isStreaming: projection.active !== undefined,
					messageCount: messages().length,
					contextWindow: model.readCurrentModel()?.contextWindow ?? 0,
					contextPercent: null,
					activeToolNames: session.bridge.product?.activeNames() ?? [read.name],
				}),
			},
		},
		metadataController: {
			readName: () => projection.document.name,
			setName: (name) => session.rename(name),
			appendEntry: async () => unsupported("metadata entry"),
			setLabel: async () => unsupported("label"),
		},
		queueController: session.queue,
		contextController: session.compaction,
	};
}
