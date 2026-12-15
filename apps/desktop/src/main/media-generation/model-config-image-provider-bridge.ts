import { createNodeConfigurationValueResolver, type NodeConfigurationValueResolver } from "@tengen/runtime-node/host";
import {
	type CustomImageFetch,
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	type ImageGenerationProtocol,
	isImageGenerationProtocol,
} from "@tengen/runtime-node/image-generation";
import type { Disposable } from "@tengen-agent/capability-sdk";
import { getAppLogger } from "../logger.js";
import type { ModelCredentialStore } from "../models/model-credential-store.js";
import {
	MASKED_MODEL_API_KEY,
	type ModelsConfig,
	type ProviderConfig,
	readModelsConfigSync,
} from "../models/model-settings-service.js";
import type { MediaArtifactStore } from "./media-artifact-store.js";
import type { MediaProviderRegistry } from "./media-provider-registry.js";
import {
	createOpenAiCompatibleMultiModelImageProvider,
	type OpenAiCompatibleImageModelConfig,
} from "./openai-compatible-image-provider.js";

/**
 * 将 `models.json` 中标记了生图能力的模型桥接注册进媒体生成 Registry（ADR-0151 修订）。
 *
 * 与独立「自定义图片服务」并存：
 * - 用户在「模型配置」给某个 AI 服务商下的模型勾选「文生图 / 图生图」后，直接复用该服务商的
 *   `baseUrl`、`apiKey` 和自定义 `headers`，无需重复录入端点和密钥。
 * - 密钥只在 `submit()` 时从 ModelCredentialStore / 环境变量延迟读取，绝不进描述符或日志。
 */

export const MODEL_CONFIG_IMAGE_PROVIDER_ID_PREFIX = "model-config:";
const log = getAppLogger("model-config-image-bridge");

export function modelConfigImageProviderId(providerId: string): string {
	return `${MODEL_CONFIG_IMAGE_PROVIDER_ID_PREFIX}${providerId}`;
}

export interface ModelConfigImageProviderBridgeOptions {
	readonly readConfig?: () => ModelsConfig;
	readonly credentials: Pick<ModelCredentialStore, "get">;
	/** 按模型配置的原始 ID 绑定网络策略，不使用带 model-config: 前缀的媒体注册 ID。 */
	readonly fetchForProvider: (providerId: string) => CustomImageFetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

function normalizeSafeHttpBaseUrl(value: string | undefined): string | undefined {
	if (!value?.trim()) return undefined;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.username || url.password || url.search || url.hash) return undefined;
	return url.toString().replace(/\/+$/, "");
}

function resolveProviderApiKey(
	provider: ProviderConfig,
	credentials: Pick<ModelCredentialStore, "get">,
	valueResolver: NodeConfigurationValueResolver,
): string | undefined {
	if (provider.credentialRef) {
		return credentials.get(provider.credentialRef);
	}
	const raw = provider.apiKey?.trim();
	if (!raw || raw === MASKED_MODEL_API_KEY) {
		return undefined;
	}
	return valueResolver.resolve(raw)?.trim() || undefined;
}

function resolveModelImageProtocol(
	providerApi: string | undefined,
	modelApi: string | undefined,
	explicitProtocol: unknown,
): ImageGenerationProtocol {
	if (isImageGenerationProtocol(explicitProtocol)) return explicitProtocol;
	const effectiveApi = (modelApi ?? providerApi)?.trim().toLowerCase();
	if (effectiveApi === "google-generative-ai" || effectiveApi === "google-gemini-images") {
		return "google-gemini";
	}
	return DEFAULT_IMAGE_GENERATION_PROTOCOL;
}

function extractImageModels(provider: ProviderConfig): OpenAiCompatibleImageModelConfig[] {
	const models: OpenAiCompatibleImageModelConfig[] = [];
	for (const model of provider.models ?? []) {
		const supportsTextToImage = model.imageGeneration?.textToImage === true;
		const supportsImageToImage = model.imageGeneration?.imageToImage === true;
		if (!supportsTextToImage && !supportsImageToImage) continue;
		const protocol = resolveModelImageProtocol(provider.api, model.api, model.imageGeneration?.protocol);
		models.push({
			id: model.id,
			...(model.modelId ? { upstreamModelId: model.modelId } : {}),
			displayName: model.name?.trim() || model.id,
			protocol,
			supportsTextToImage,
			supportsImageToImage,
		});
	}
	return models;
}

function hasExplicitAuthHeader(headers: Record<string, string> | undefined): boolean {
	if (!headers) return false;
	return Object.keys(headers).some((key) => {
		const lower = key.toLowerCase();
		return lower === "authorization" || lower === "x-goog-api-key" || lower === "x-api-key";
	});
}

interface ActiveRegistration {
	readonly fingerprint: string;
	readonly disposable: Disposable;
}

export class ModelConfigImageProviderBridge {
	private readonly readConfig: () => ModelsConfig;
	private readonly valueResolver: NodeConfigurationValueResolver;
	private readonly registrations = new Map<string, ActiveRegistration>();

	constructor(
		private readonly registry: MediaProviderRegistry,
		private readonly artifacts: MediaArtifactStore,
		private readonly options: ModelConfigImageProviderBridgeOptions,
	) {
		this.readConfig = options.readConfig ?? readModelsConfigSync;
		this.valueResolver = createNodeConfigurationValueResolver({ environment: options.env ?? process.env });
	}

	sync(config?: ModelsConfig): void {
		const resolvedConfig = config ?? this.readConfig();
		const desiredIds = new Set<string>();

		for (const [providerId, provider] of Object.entries(resolvedConfig.providers)) {
			if (provider.disabled) continue;
			const models = extractImageModels(provider);
			if (models.length === 0) continue;

			const baseUrl = normalizeSafeHttpBaseUrl(provider.baseUrl);
			if (!baseUrl) {
				log.warn("跳过生图桥接：服务商缺少合法的 HTTP(S) Base URL", { providerId });
				continue;
			}

			desiredIds.add(providerId);
			const displayName = provider.displayName?.trim() || providerId;
			const headers = provider.headers ? { ...provider.headers } : undefined;
			const requireApiKey =
				!hasExplicitAuthHeader(headers) && Boolean(provider.credentialRef || provider.apiKey?.trim());

			const fingerprint = JSON.stringify({
				displayName,
				baseUrl,
				headers: headers ?? null,
				models,
				requireApiKey,
				credentialRef: provider.credentialRef ?? null,
				hasApiKey: Boolean(provider.apiKey?.trim()),
			});

			const existing = this.registrations.get(providerId);
			if (existing?.fingerprint === fingerprint) continue;

			existing?.disposable.dispose();
			try {
				const disposable = this.registry.registerProvider(
					createOpenAiCompatibleMultiModelImageProvider(
						this.artifacts,
						{
							providerId: modelConfigImageProviderId(providerId),
							displayName,
							baseUrl,
							headers,
							models,
							requireApiKey,
							missingApiKeyMessage: `The API key for AI service "${displayName}" is not available. Check it in Settings → Models.`,
						},
						() => {
							const latest = this.readConfig().providers[providerId] ?? provider;
							return resolveProviderApiKey(latest, this.options.credentials, this.valueResolver);
						},
						this.options.fetchForProvider(providerId),
					),
				);
				this.registrations.set(providerId, { fingerprint, disposable });
			} catch (error) {
				this.registrations.delete(providerId);
				log.warn("桥接模型配置中的生图服务失败", {
					providerId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		for (const [providerId, active] of [...this.registrations.entries()]) {
			if (desiredIds.has(providerId)) continue;
			active.disposable.dispose();
			this.registrations.delete(providerId);
		}
	}

	dispose(): void {
		for (const active of this.registrations.values()) active.disposable.dispose();
		this.registrations.clear();
	}
}
