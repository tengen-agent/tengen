import type { ThinkingLevel } from "@tengen/agent-core";
import {
	type Api,
	type Model,
	modelsAreEqual,
	providerAuthenticationError,
	providerModelNotFoundError,
	resolveModelThinkingLevel,
} from "@tengen/ai";
import type {
	RuntimeSnapshotAcquireContext,
	RuntimeTurnCredentialBinding,
	RuntimeTurnModelBinding,
	RuntimeTurnModelBindingProvider,
} from "../kernel/contracts.js";
import type {
	RuntimeModelSelectionStrategy,
	RuntimeSessionModelController,
	RuntimeSessionModelView,
} from "./session-ports.js";

/** Session 作用域的模型目录；具体 Registry 和远端加载留给组合根适配。 */
export interface RuntimeModelCatalog {
	refresh(): void;
	listAvailable(): readonly Model<Api>[];
	find(provider: string, modelId: string): Model<Api> | undefined;
}

/** Session 作用域的凭证解析与认证刷新边界。 */
export interface RuntimeModelCredentialResolver {
	resolve(model: Model<Api>): Promise<string | undefined>;
	refreshAuth(token: string | undefined): Promise<void>;
}

export interface RuntimeModelOptions {
	readonly initialModel: Model<Api>;
	readonly initialThinkingLevel: ThinkingLevel;
	readonly catalog: RuntimeModelCatalog;
	readonly credentials: RuntimeModelCredentialResolver;
}

export interface RuntimeModelRuntime
	extends RuntimeSessionModelController,
		RuntimeSessionModelView,
		RuntimeTurnModelBindingProvider {
	readThinkingLevel(): ThinkingLevel;
}

/**
 * Runtime Session 的模型单一事实源。
 *
 * Controller、View、State 和 Turn binding 必须共享同一实例，避免宿主显示状态与
 * 实际模型执行分离。bind() 返回独立冻结对象，后续切模不会修改活动 Turn。
 */
export class RuntimeModel implements RuntimeModelRuntime {
	private readonly catalog: RuntimeModelCatalog;
	private readonly credentials: RuntimeModelCredentialResolver;
	private currentModel: Model<Api>;
	private thinkingLevel: ThinkingLevel;
	private configurationRevision = 0;
	private credentialRevocationRevision = 0;

	constructor(options: RuntimeModelOptions) {
		this.catalog = options.catalog;
		this.credentials = options.credentials;
		this.currentModel = options.initialModel;
		this.thinkingLevel = resolveModelThinkingLevel(this.currentModel, options.initialThinkingLevel);
	}

	async selectModel(modelKey: string, strategy: RuntimeModelSelectionStrategy): Promise<void> {
		const model = this.findModel(modelKey);
		if (!model) {
			const [provider, ...rest] = modelKey.split("/");
			throw providerModelNotFoundError(provider, rest.join("/"));
		}
		if (strategy === "if-changed" && modelsAreEqual(this.currentModel, model)) return;

		const revision = ++this.configurationRevision;
		const apiKey = await this.credentials.resolve(model);
		if (!apiKey) {
			throw providerAuthenticationError(model, `No credentials configured for ${model.provider}/${model.id}`);
		}
		if (revision !== this.configurationRevision) return;
		this.currentModel = model;
		this.thinkingLevel = resolveModelThinkingLevel(model, this.thinkingLevel);
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.configurationRevision += 1;
		this.thinkingLevel = resolveModelThinkingLevel(this.currentModel, level);
	}

	async refreshAuth(token: string | undefined): Promise<void> {
		if (token === undefined) this.credentialRevocationRevision += 1;
		await this.credentials.refreshAuth(token);
	}

	readCurrentModel(): Model<Api> {
		return this.currentModel;
	}

	readThinkingLevel(): ThinkingLevel {
		return this.thinkingLevel;
	}

	refreshAvailableModels(): void {
		this.catalog.refresh();
	}

	readAvailableModels(): readonly Model<Api>[] {
		return [...this.catalog.listAvailable()];
	}

	resolveApiKey(model: Model<Api>): Promise<string | undefined> {
		return this.credentials.resolve(model);
	}

	async bind(context?: RuntimeSnapshotAcquireContext): Promise<RuntimeTurnModelBinding> {
		const requested = context?.request?.model;
		// 在异步解析前固定代次，避免等待期间的撤权被迟到的凭证覆盖。
		const credentialRevision = this.credentialRevocationRevision;
		if (!requested?.key) {
			// 目录刷新会替换同名模型。只在新快照同步捕获同端点的传输偏好和思考协议，
			// 不覆盖会话专属参数，也不修改在途 Turn 已持有的模型。
			const current = this.currentModel;
			const latest = this.catalog.find(current.provider, current.id);
			if (
				latest &&
				latest.api === current.api &&
				latest.baseUrl === current.baseUrl &&
				latest.gatewayUrl === current.gatewayUrl &&
				(latest.transportPreference !== current.transportPreference ||
					latest.fineGrainedToolStreaming !== current.fineGrainedToolStreaming ||
					latest.thinkingProtocol !== current.thinkingProtocol)
			) {
				this.currentModel = {
					...current,
					transportPreference: latest.transportPreference,
					fineGrainedToolStreaming: latest.fineGrainedToolStreaming,
					thinkingProtocol: latest.thinkingProtocol,
				};
			}
		}
		if (!requested?.key && requested?.reasoning === undefined) {
			const model = this.currentModel;
			const thinkingLevel = this.thinkingLevel;
			const apiKey = await this.credentials.resolve(model);
			return createModelBinding(model, thinkingLevel, this.createCredentialBinding(apiKey, credentialRevision));
		}

		// 预览只取得快照，不参与显式模型选择之间的代次仲裁。
		const revision = context?.reason === "preview" ? this.configurationRevision : ++this.configurationRevision;
		let model = this.currentModel;
		if (requested.key) {
			model =
				this.findModel(requested.key) ??
				(() => {
					const [provider, ...rest] = requested.key!.split("/");
					throw providerModelNotFoundError(provider, rest.join("/"));
				})();
		}
		const requestedThinkingLevel = (requested.reasoning ?? this.thinkingLevel) as ThinkingLevel;
		const apiKey = await this.credentials.resolve(model);
		if (requested.key && !modelsAreEqual(model, this.currentModel)) {
			if (!apiKey) {
				throw providerAuthenticationError(model, `No credentials configured for ${model.provider}/${model.id}`);
			}
		}
		const thinkingLevel = resolveModelThinkingLevel(model, requestedThinkingLevel);
		if (
			revision === this.configurationRevision &&
			!context?.signal.aborted &&
			context?.reason !== "preview" &&
			credentialRevision === this.credentialRevocationRevision
		) {
			this.currentModel = model;
			this.thinkingLevel = thinkingLevel;
		}
		return createModelBinding(model, thinkingLevel, this.createCredentialBinding(apiKey, credentialRevision));
	}

	private createCredentialBinding(apiKey: string | undefined, revision: number): RuntimeTurnCredentialBinding {
		return Object.freeze({
			resolve: () => (revision === this.credentialRevocationRevision ? apiKey : undefined),
		});
	}

	private findModel(modelKey: string): Model<Api> | undefined {
		const [provider, ...rest] = modelKey.split("/");
		const modelId = rest.join("/");
		return (
			this.catalog
				.listAvailable()
				.find((candidate) => candidate.provider === provider && candidate.id === modelId) ??
			this.catalog.find(provider, modelId)
		);
	}
}

function createModelBinding(
	model: Model<Api>,
	thinkingLevel: ThinkingLevel,
	credential: RuntimeTurnCredentialBinding,
): RuntimeTurnModelBinding {
	return Object.freeze({
		model,
		reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
		credential,
	});
}
