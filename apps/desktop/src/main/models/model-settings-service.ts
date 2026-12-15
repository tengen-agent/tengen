import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AnthropicThinkingProtocol,
	isAnthropicMessagesApi,
	isAnthropicThinkingProtocol,
	type ModelTransportPreference,
	supportsAutoVersionPath,
	supportsFineGrainedToolStreaming,
	supportsModelTransportPreference,
} from "@tengen/ai/protocol";
import { getAgentDir } from "@tengen/coding-agent/config";
import { atomicWriteJSON } from "@tengen/toolkit/atomic-write";
import type {
	ModelConfigSnapshot,
	ModelDefaultResult,
	ModelDefinitionDetail,
	ModelListResult,
	ModelProviderConfigSnapshot,
	ModelProviderDetail,
	ModelProviderUpsertData,
} from "@tengen-agent/capability-sdk";
import { isImageOnlyModelApi } from "../../shared/image-generation-models.js";
import type { ModelCredentialStore } from "./model-credential-store.js";

export interface ModelsConfig {
	defaultModel?: string;
	providers: Record<string, ProviderConfig>;
}

export interface ProviderConfig {
	baseUrl?: string;
	apiKey?: string;
	/** Opaque reference to an API key held by the desktop credential vault. */
	credentialRef?: string;
	api?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	displayName?: string;
	/**
	 * "template" = 由预设服务商采纳而来;"magpie" = 由 Magpie 在其 Agents 页写入并负责还原,
	 * Tengen 只读不改,密钥也留在文件里(Magpie 以此判断是否仍连接着)。
	 */
	source?: "template" | "magpie";
	templateId?: string;
	icon?: string;
	/** 预设服务商模型列表最近一次从上游 /models 同步的时间(ISO)。 */
	modelsSyncedAt?: string;
	/**
	 * 该服务商的模型请求是否经应用代理出网。缺省(undefined)跟随全局，即代理
	 * 开启后默认走代理；显式 false 才排除。应用代理未启用时本字段无效。
	 */
	useProxy?: boolean;
	transportPreference?: ModelTransportPreference;
	fineGrainedToolStreaming?: boolean;
	/** OpenAI 系与 Gemini 原生端点缺版本段时是否自动补 `/v1` 或 `/v1beta`;缺省开启。 */
	autoVersionPath?: boolean;
	/** 用户手动停用:保留配置与密钥,但不参与模型列表与请求。缺省视为启用。 */
	disabled?: boolean;
	models?: ModelDefinition[];
	modelOverrides?: Record<string, Record<string, unknown>>;
}

export type ImageGenerationProtocol = "openai-images" | "google-gemini" | "openai-responses";

export interface ModelImageGenerationCapabilities {
	textToImage?: boolean;
	imageToImage?: boolean;
	protocol?: ImageGenerationProtocol;
}

export interface ModelDefinition {
	id: string;
	modelId?: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	thinkingProtocol?: AnthropicThinkingProtocol;
	reasoningLevels?: string[];
	defaultReasoningLevel?: string;
	input?: string[];
	/** 生图能力标记：勾选后主进程会将该模型注册进媒体生成服务，可在「Agent 配置 → 图片」中直接选用。 */
	imageGeneration?: ModelImageGenerationCapabilities;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface ModelSettingsServiceOptions {
	readonly readConfig: () => Promise<ModelsConfig>;
	readonly refreshRegistry: () => Promise<void>;
	readonly writeConfig: (config: ModelsConfig) => Promise<void>;
	readonly credentials: ModelCredentialStore;
	/** Post-commit signal; observers must not receive credential values. */
	readonly onProviderAccessChanged?: (providerIds: readonly string[]) => void;
	/** Post-commit signal for model catalog consumers. */
	readonly onConfigChanged?: (providerIds: readonly string[]) => void;
}

/** 与运行时模型注册表共用同一路径解析（尊重 TENGEN_CODING_AGENT_DIR / TENGEN_HOME）。 */
export function getModelsConfigPath(): string {
	return join(getAgentDir(), "models.json");
}

export const MODELS_CONFIG_PATH = getModelsConfigPath();
export const MASKED_MODEL_API_KEY = "***";
const RETIRED_CODEX_API = "openai-codex-responses";

function isTransportPreference(value: unknown): value is ModelTransportPreference {
	return value === "sse" || value === "prefer-websocket";
}

function stripLegacyPeripheralFields(config: ModelsConfig): ModelsConfig {
	const next = { ...config } as ModelsConfig & {
		peripheralModel?: unknown;
		peripheralModelReasoningLevel?: unknown;
	};
	delete next.peripheralModel;
	delete next.peripheralModelReasoningLevel;
	return next;
}

export function readModelsConfigSync(): ModelsConfig {
	return readModelsConfigFileSync() ?? { providers: {} };
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The settings UI must be able to enumerate and edit providers even when runtime validation fails.
// Keep unreadable structures out of credential migration, but preserve them when saving other providers.
function canEditProvider(value: unknown): value is ProviderConfig {
	if (!record(value)) return false;
	for (const key of ["apiKey", "credentialRef", "baseUrl", "api", "displayName", "icon"]) {
		if (value[key] !== undefined && typeof value[key] !== "string") return false;
	}
	if (value.transportPreference !== undefined && !isTransportPreference(value.transportPreference)) return false;
	if (value.fineGrainedToolStreaming !== undefined && typeof value.fineGrainedToolStreaming !== "boolean")
		return false;
	if (value.autoVersionPath !== undefined && typeof value.autoVersionPath !== "boolean") return false;
	if (value.modelOverrides !== undefined && !record(value.modelOverrides)) return false;
	if (value.models === undefined) return true;
	return (
		Array.isArray(value.models) &&
		value.models.every(
			(model: unknown) =>
				record(model) &&
				typeof model.id === "string" &&
				(model.thinkingProtocol === undefined || isAnthropicThinkingProtocol(model.thinkingProtocol)) &&
				[model.input, model.reasoningLevels].every(
					(list) => list === undefined || (Array.isArray(list) && list.every((item) => typeof item === "string")),
				),
		)
	);
}

function readConfigParts(): { config: ModelsConfig; invalid: Record<string, unknown> } | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(getModelsConfigPath(), "utf8"));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? { config: { providers: {} }, invalid: {} } : null;
	}
	if (!record(parsed) || !record(parsed.providers)) return null;
	const providers: Record<string, ProviderConfig> = Object.create(null);
	const invalid: Record<string, unknown> = Object.create(null);
	for (const [id, value] of Object.entries(parsed.providers)) {
		if (canEditProvider(value)) providers[id] = value;
		else invalid[id] = value;
	}
	return { config: stripLegacyPeripheralFields({ ...parsed, providers }), invalid };
}

/** A watcher can ignore incomplete files without hiding healthy providers in a valid document. */
export function readModelsConfigFileSync(): ModelsConfig | null {
	return readConfigParts()?.config ?? null;
}

export async function readModelsConfig(): Promise<ModelsConfig> {
	return readModelsConfigSync();
}

export async function writeModelsConfig(config: ModelsConfig): Promise<void> {
	const previous = readConfigParts();
	if (!previous) throw new Error("Cannot overwrite an unreadable models.json");
	atomicWriteJSON(getModelsConfigPath(), {
		...stripLegacyPeripheralFields(config),
		providers: { ...previous.invalid, ...config.providers },
	});
}

function maskSecret(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value.length === 0) return "";
	return MASKED_MODEL_API_KEY;
}

function redactRecordSecrets(
	record: Record<string, string> | undefined,
	secretKeys: readonly string[] = ["authorization", "api-key", "apikey", "x-api-key", "token", "secret", "password"],
): Record<string, string> | undefined {
	if (!record) return undefined;
	const next: Record<string, string> = {};
	for (const [key, value] of Object.entries(record)) {
		const lower = key.toLowerCase();
		next[key] = secretKeys.some((secretKey) => lower.includes(secretKey)) ? "***" : value;
	}
	return next;
}

function copyModel(model: ModelDefinition): ModelDefinitionDetail {
	return {
		id: model.id,
		...(model.modelId === undefined ? {} : { modelId: model.modelId }),
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.api === undefined ? {} : { api: model.api }),
		...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
		...(model.thinkingProtocol === undefined ? {} : { thinkingProtocol: model.thinkingProtocol }),
		...(model.reasoningLevels === undefined ? {} : { reasoningLevels: [...model.reasoningLevels] }),
		...(model.defaultReasoningLevel === undefined ? {} : { defaultReasoningLevel: model.defaultReasoningLevel }),
		...(model.input === undefined ? {} : { input: [...model.input] }),
		...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
		...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
		...(model.cost === undefined ? {} : { cost: { ...model.cost } }),
	};
}

function redactProvider(provider: ProviderConfig): ModelProviderConfigSnapshot {
	const apiKey = maskSecret(provider.apiKey);
	const headers = redactRecordSecrets(provider.headers);
	return {
		...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
		...(apiKey === undefined ? {} : { apiKey }),
		...(provider.api === undefined ? {} : { api: provider.api }),
		...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
		...(provider.authHeader === undefined ? {} : { authHeader: provider.authHeader }),
		...(provider.useProxy === undefined ? {} : { useProxy: provider.useProxy }),
		...(supportsModelTransportPreference(provider.api) && provider.transportPreference
			? { transportPreference: provider.transportPreference }
			: {}),
		...(supportsFineGrainedToolStreaming(provider.api) && provider.fineGrainedToolStreaming !== undefined
			? { fineGrainedToolStreaming: provider.fineGrainedToolStreaming }
			: {}),
		...(provider.autoVersionPath === undefined ? {} : { autoVersionPath: provider.autoVersionPath }),
		...(headers === undefined ? {} : { headers }),
		...(provider.models === undefined ? {} : { models: provider.models.map(copyModel) }),
	};
}

/** 空模型列表表示该 provider 不枚举模型，任何 id 都算存在（与 assertModelKeyExists 一致）。 */
function modelKeyExists(providers: Record<string, ProviderConfig>, modelKey: string): boolean {
	const slash = modelKey.indexOf("/");
	if (slash <= 0) return false;
	const provider = providers[modelKey.slice(0, slash)];
	if (!provider) return false;
	const models = provider.models ?? [];
	return models.length === 0 || models.some((model) => model.id === modelKey.slice(slash + 1));
}

function assertModelKeyExists(config: ModelsConfig, modelKey: string, operation: string): void {
	const slash = modelKey.indexOf("/");
	if (slash <= 0) {
		throw new Error(
			`Refused operation "${operation}": invalid modelKey=${JSON.stringify(modelKey)}. Expected "provider/modelId".`,
		);
	}
	const providerId = modelKey.slice(0, slash);
	const modelId = modelKey.slice(slash + 1);
	const provider = config.providers[providerId];
	if (!provider) {
		throw new Error(
			`Refused operation "${operation}": model provider ${JSON.stringify(providerId)} not found. Call models.query list.`,
		);
	}
	const models = provider.models ?? [];
	if (models.length > 0 && !models.some((model) => model.id === modelId)) {
		throw new Error(
			`Refused operation "${operation}": model ${JSON.stringify(modelKey)} not found on provider ${JSON.stringify(providerId)}.`,
		);
	}
}

function cloneModelsConfig(config: ModelsConfig): ModelsConfig {
	return {
		...(config.defaultModel === undefined ? {} : { defaultModel: config.defaultModel }),
		providers: Object.fromEntries(
			Object.entries(config.providers).map(([id, provider]) => [
				id,
				{
					...provider,
					...(provider.headers === undefined ? {} : { headers: { ...provider.headers } }),
					...(provider.models === undefined
						? {}
						: {
								models: provider.models.map((model) => ({
									...model,
									...(model.imageGeneration === undefined
										? {}
										: { imageGeneration: { ...model.imageGeneration } }),
								})),
							}),
					...(provider.modelOverrides === undefined
						? {}
						: {
								modelOverrides: Object.fromEntries(
									Object.entries(provider.modelOverrides).map(([modelId, value]) => [modelId, { ...value }]),
								),
							}),
				},
			]),
		),
	};
}

function normalizeExternalApiKeySource(value: string): string | undefined {
	const trimmed = value.trim();
	if (/^![\s\S]+/.test(trimmed)) return trimmed;
	const envMatch = /^env:([A-Z_][A-Z0-9_]*)$/i.exec(trimmed);
	if (envMatch?.[1]) return `env:${envMatch[1]}`;
	const shellEnvMatch = /^\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))$/.exec(trimmed);
	const shellEnvName = shellEnvMatch?.[1] ?? shellEnvMatch?.[2];
	if (shellEnvName) return `env:${shellEnvName}`;
	const commandMatch = /^cmd:([\s\S]+)$/i.exec(trimmed);
	if (commandMatch?.[1]) return `!${commandMatch[1]}`;
	if (/^[A-Z_][A-Z0-9_]*$/.test(trimmed)) return trimmed;
	return undefined;
}

function rendererConfig(config: ModelsConfig): ModelsConfig {
	const next = cloneModelsConfig(config);
	for (const provider of Object.values(next.providers)) {
		if (provider.credentialRef || (provider.apiKey && !normalizeExternalApiKeySource(provider.apiKey))) {
			provider.apiKey = MASKED_MODEL_API_KEY;
		}
	}
	return next;
}

type PersistInputMode = "renderer" | "resolved";

export class ModelSettingsService {
	private mutationQueue: Promise<void> = Promise.resolve();
	private legacyMigration: Promise<void> | undefined;

	constructor(private readonly options: ModelSettingsServiceOptions) {}

	async getConfig(): Promise<ModelsConfig> {
		await this.mutationQueue;
		await this.ensureLegacyCredentialsMigrated();
		return this.resolveCredentials(await this.options.readConfig());
	}

	async getRendererConfig(): Promise<ModelsConfig> {
		await this.mutationQueue;
		await this.ensureLegacyCredentialsMigrated();
		return rendererConfig(await this.options.readConfig());
	}

	/** Main-process only. IPC callers must not return this value to the renderer. */
	async getProviderApiKey(providerId: string): Promise<string | undefined> {
		return (await this.getConfig()).providers[providerId]?.apiKey;
	}

	async replaceConfig(config: ModelsConfig): Promise<void> {
		await this.runMutation(async () => {
			await this.ensureLegacyCredentialsMigrated();
			await this.persist(config, await this.options.readConfig(), "renderer");
		});
	}

	/**
	 * models.json 被应用外的程序改过（如 Magpie 在 Agents 页接入或断开 Tengen）之后调用：
	 * 不写盘，只让运行时重读并通知各处刷新，否则要重启 Tengen 才看得到。
	 */
	async reloadAfterExternalChange(providerIds: readonly string[]): Promise<void> {
		await this.runMutation(async () => {
			await this.options.refreshRegistry();
			if (providerIds.length === 0) return;
			this.notifyProviderAccessChanged(providerIds);
			this.options.onConfigChanged?.(providerIds);
		});
	}

	async list(): Promise<ModelListResult> {
		const config = await this.getConfig();
		return {
			defaultModel: config.defaultModel ?? null,
			providers: Object.entries(config.providers)
				.filter(([, provider]) => !provider.disabled && provider.api !== RETIRED_CODEX_API)
				.flatMap(([id, provider]) => {
					const rawModels = provider.models ?? [];
					const chatModels = rawModels.filter(
						(model) => model.api !== RETIRED_CODEX_API && !isImageOnlyModelApi(model.api ?? provider.api),
					);
					// 纯生图服务商（无对话模型）不进入对话模型列表。
					if (chatModels.length === 0 && (rawModels.length > 0 || isImageOnlyModelApi(provider.api))) return [];
					return [
						{
							id,
							displayName: provider.displayName ?? id,
							...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
							...(provider.api === undefined ? {} : { api: provider.api }),
							hasApiKey: Boolean(provider.apiKey),
							...(provider.icon === undefined ? {} : { icon: provider.icon }),
							modelCount: chatModels.length,
							models: chatModels.map((model) => ({
								id: model.id,
								...(model.name === undefined ? {} : { name: model.name }),
								...(model.api === undefined ? {} : { api: model.api }),
								...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
							})),
						},
					];
				}),
		};
	}

	async getSanitizedConfig(): Promise<ModelConfigSnapshot> {
		const config = await this.getConfig();
		const providers: Record<string, ModelProviderConfigSnapshot> = {};
		for (const [id, provider] of Object.entries(config.providers)) providers[id] = redactProvider(provider);
		return {
			...(config.defaultModel === undefined ? {} : { defaultModel: config.defaultModel }),
			providers,
		};
	}

	async getSanitizedProvider(providerId: string): Promise<ModelProviderDetail> {
		const config = await this.getConfig();
		const provider = config.providers[providerId];
		if (!provider) throw new Error(`Provider not found: ${providerId}`);
		return { provider: providerId, ...redactProvider(provider) };
	}

	async validateModelKey(modelKey: string, operation = "set-default"): Promise<void> {
		assertModelKeyExists(await this.getConfig(), modelKey, operation);
	}

	async setDefault(modelKey: string): Promise<ModelDefaultResult> {
		return this.runMutation(async () => {
			await this.ensureLegacyCredentialsMigrated();
			const config = await this.options.readConfig();
			assertModelKeyExists(config, modelKey, "set-default");
			await this.persist({ ...config, defaultModel: modelKey }, config, "resolved");
			return { defaultModel: modelKey };
		});
	}

	async upsertProvider(providerId: string, data: ModelProviderUpsertData): Promise<ModelProviderConfigSnapshot> {
		return this.runMutation(async () => {
			await this.ensureLegacyCredentialsMigrated();
			const config = await this.options.readConfig();
			const existing = config.providers[providerId] ?? {};
			const next: ProviderConfig = { ...existing };
			if (data.baseUrl !== undefined) next.baseUrl = data.baseUrl;
			if (data.apiKey !== undefined) next.apiKey = data.apiKey;
			if (data.api !== undefined) next.api = data.api;
			if (data.displayName !== undefined) next.displayName = data.displayName;
			if (data.authHeader !== undefined) next.authHeader = data.authHeader;
			if (data.useProxy !== undefined) next.useProxy = data.useProxy;
			if (data.transportPreference === null) delete next.transportPreference;
			else if (data.transportPreference !== undefined) next.transportPreference = data.transportPreference;
			if (data.fineGrainedToolStreaming === null) delete next.fineGrainedToolStreaming;
			else if (data.fineGrainedToolStreaming !== undefined)
				next.fineGrainedToolStreaming = data.fineGrainedToolStreaming;
			if (data.autoVersionPath === null) delete next.autoVersionPath;
			else if (data.autoVersionPath !== undefined) next.autoVersionPath = data.autoVersionPath;
			if (data.headers !== undefined) next.headers = { ...data.headers };
			if (data.models !== undefined) next.models = data.models.map((model) => ({ ...model }));
			const persisted = await this.persist(
				{ ...config, providers: { ...config.providers, [providerId]: next } },
				config,
				"resolved",
			);
			return redactProvider(this.resolveProvider(persisted.providers[providerId] ?? {}));
		});
	}

	async removeProvider(providerId: string): Promise<void> {
		await this.runMutation(async () => {
			await this.ensureLegacyCredentialsMigrated();
			const config = await this.options.readConfig();
			if (!config.providers[providerId]) return;
			const providers = { ...config.providers };
			delete providers[providerId];
			const next = { ...config, providers };
			if (next.defaultModel?.startsWith(`${providerId}/`)) delete next.defaultModel;
			await this.persist(next, config, "resolved");
		});
	}

	async replaceOwnedProviders(owner: string, providers: Record<string, ModelProviderUpsertData>): Promise<void> {
		const prefix = `${owner}.`;
		await this.runMutation(async () => {
			await this.ensureLegacyCredentialsMigrated();
			const config = await this.options.readConfig();
			const nextProviders: Record<string, ProviderConfig> = {};
			for (const [providerId, provider] of Object.entries(config.providers)) {
				if (!providerId.startsWith(prefix)) nextProviders[providerId] = provider;
			}
			for (const [localProviderId, data] of Object.entries(providers)) {
				const providerId = `${owner}.${localProviderId}`;
				if (!providerId.startsWith(prefix)) throw new Error("Owned provider escaped its plugin namespace");
				nextProviders[providerId] = {
					...(data.baseUrl === undefined ? {} : { baseUrl: data.baseUrl }),
					...(data.apiKey === undefined ? {} : { apiKey: data.apiKey }),
					...(data.api === undefined ? {} : { api: data.api }),
					...(data.displayName === undefined ? {} : { displayName: data.displayName }),
					...(data.authHeader === undefined ? {} : { authHeader: data.authHeader }),
					...(data.transportPreference ? { transportPreference: data.transportPreference } : {}),
					...(data.fineGrainedToolStreaming != null
						? { fineGrainedToolStreaming: data.fineGrainedToolStreaming }
						: {}),
					...(data.autoVersionPath != null ? { autoVersionPath: data.autoVersionPath } : {}),
					...(data.headers === undefined ? {} : { headers: { ...data.headers } }),
					...(data.models === undefined ? {} : { models: data.models.map((model) => ({ ...model })) }),
				};
			}
			const next = { ...config, providers: nextProviders };
			// 只在默认模型确实随本次替换消失时才清除。插件几乎每次刷新都会重发同一批
			// 模型，无条件清除会让用户选中的默认模型在每次重启后被悄悄重置。
			if (next.defaultModel?.startsWith(prefix) && !modelKeyExists(nextProviders, next.defaultModel)) {
				delete next.defaultModel;
			}
			await this.persist(next, config, "resolved");
		});
	}

	/**
	 * 插件读回自己已发布的 providers，键为去掉 `<owner>.` 前缀的局部 id。
	 *
	 * 没有读回能力，插件每次写入都只能从零重建「全部真相」；而它的上游数据源往往
	 * 是最终一致的，于是「这一次还没读到」会被写成「用户没有这个模型了」。能读回，
	 * 插件才能做增量对账——让删除必须有正向证据，而不是靠时序运气。
	 */
	async listOwnedProviders(owner: string): Promise<Record<string, ModelProviderConfigSnapshot>> {
		await this.mutationQueue;
		await this.ensureLegacyCredentialsMigrated();
		const prefix = `${owner}.`;
		const config = await this.options.readConfig();
		return Object.fromEntries(
			Object.entries(config.providers)
				.filter(([providerId]) => providerId.startsWith(prefix))
				.map(([providerId, provider]) => [providerId.slice(prefix.length), redactProvider(provider)]),
		);
	}

	private async persist(config: ModelsConfig, current: ModelsConfig, mode: PersistInputMode): Promise<ModelsConfig> {
		const persisted = cloneModelsConfig(config);
		const writes = new Map<string, string>();
		const nextRefs = new Map<string, string>();
		const credentialWriteProviders = new Set<string>();

		for (const [providerId, provider] of Object.entries(persisted.providers)) {
			const currentProvider = current.providers[providerId];
			if (
				provider.fineGrainedToolStreaming !== undefined &&
				typeof provider.fineGrainedToolStreaming !== "boolean"
			) {
				throw new Error("Invalid fine-grained tool streaming preference");
			}
			if (!supportsFineGrainedToolStreaming(provider.api) && !isManagedByMagpie(provider)) {
				delete provider.fineGrainedToolStreaming;
			}
			if (provider.autoVersionPath !== undefined && typeof provider.autoVersionPath !== "boolean") {
				throw new Error("Invalid endpoint version path preference");
			}
			// 未声明端点协议时保留：模型级协议仍可能是 OpenAI 系或 Gemini。
			if (provider.api !== undefined && !supportsAutoVersionPath(provider.api) && !isManagedByMagpie(provider)) {
				delete provider.autoVersionPath;
			}
			if (!isManagedByMagpie(provider)) {
				for (const model of provider.models ?? []) {
					if (model.thinkingProtocol === undefined) continue;
					if (!isAnthropicThinkingProtocol(model.thinkingProtocol))
						throw new Error("Invalid model thinking protocol");
					if (model.thinkingProtocol === "auto" || !isAnthropicMessagesApi(model.api || provider.api)) {
						delete model.thinkingProtocol;
					}
				}
			}
			if (provider.transportPreference !== undefined && !isTransportPreference(provider.transportPreference)) {
				throw new Error("Invalid endpoint transport preference");
			}
			if (!supportsModelTransportPreference(provider.api) && !isManagedByMagpie(provider))
				delete provider.transportPreference;
			if (provider.api === RETIRED_CODEX_API && currentProvider?.api !== RETIRED_CODEX_API) {
				throw new Error("The standalone Codex endpoint has been retired");
			}
			if (provider.api !== RETIRED_CODEX_API && currentProvider?.api === RETIRED_CODEX_API) {
				// OAuth 凭据不能通过掩码、外部引用或原有认证头迁移到普通 API 端点。
				if (
					provider.apiKey === MASKED_MODEL_API_KEY ||
					(provider.apiKey && provider.apiKey === currentProvider.apiKey) ||
					(provider.credentialRef && !provider.apiKey) ||
					Object.entries(provider.headers ?? {}).some(
						([key, value]) =>
							/^(authorization|chatgpt-account-id|x-api-key|cookie)$/i.test(key) &&
							currentProvider.headers?.[key] === value,
					)
				) {
					throw new Error("Reconfigure credentials when replacing a retired Codex endpoint");
				}
				delete provider.credentialRef;
			}
			const value = provider.apiKey;
			const currentRef =
				provider.credentialRef ??
				(currentProvider?.api === RETIRED_CODEX_API && provider.api !== RETIRED_CODEX_API
					? undefined
					: currentProvider?.credentialRef);

			if (mode === "renderer" && value === MASKED_MODEL_API_KEY) {
				if (currentRef) {
					provider.credentialRef = currentRef;
					delete provider.apiKey;
					this.registerCredentialRef(nextRefs, currentRef, providerId);
				} else if (currentProvider?.apiKey) {
					provider.apiKey = currentProvider.apiKey;
				} else {
					delete provider.apiKey;
				}
				continue;
			}

			if (value === undefined) {
				if (mode === "resolved" && currentRef) {
					provider.credentialRef = currentRef;
					this.registerCredentialRef(nextRefs, currentRef, providerId);
				} else {
					delete provider.credentialRef;
				}
				continue;
			}

			const externalSource = normalizeExternalApiKeySource(value);
			if (externalSource) {
				provider.apiKey = externalSource;
				delete provider.credentialRef;
				continue;
			}
			if (isManagedByMagpie(provider)) continue;

			if (!this.options.credentials.isAvailable() && !currentRef && currentProvider?.apiKey === value) {
				provider.apiKey = value;
				continue;
			}

			const credentialRef = currentRef ?? randomUUID();
			provider.credentialRef = credentialRef;
			delete provider.apiKey;
			writes.set(credentialRef, value);
			credentialWriteProviders.add(providerId);
			this.registerCredentialRef(nextRefs, credentialRef, providerId);
		}

		const currentRefs = new Set(
			Object.values(current.providers)
				.map((provider) => provider.credentialRef)
				.filter((value): value is string => Boolean(value)),
		);
		const removals = [...currentRefs].filter((credentialRef) => !nextRefs.has(credentialRef));
		const affectedRefs = new Set([...writes.keys(), ...removals]);
		const snapshots = new Map<string, string | undefined>();
		for (const credentialRef of affectedRefs) {
			snapshots.set(credentialRef, this.options.credentials.get(credentialRef));
		}

		try {
			for (const [credentialRef, value] of writes) this.options.credentials.set(credentialRef, value);
			for (const credentialRef of removals) this.options.credentials.remove(credentialRef);
			await this.options.writeConfig(persisted);
		} catch (error) {
			this.restoreCredentials(snapshots);
			throw error;
		}
		await this.options.refreshRegistry();
		const accessChangedProviders = [
			...new Set([...Object.keys(persisted.providers), ...Object.keys(current.providers)]),
		].filter(
			(providerId) =>
				credentialWriteProviders.has(providerId) ||
				!sameProviderAccess(current.providers[providerId], persisted.providers[providerId]),
		);
		if (accessChangedProviders.length > 0) this.notifyProviderAccessChanged(accessChangedProviders);
		this.options.onConfigChanged?.(Object.keys(persisted.providers));
		return persisted;
	}

	private resolveCredentials(config: ModelsConfig): ModelsConfig {
		const resolved = cloneModelsConfig(config);
		for (const provider of Object.values(resolved.providers)) {
			if (!provider.credentialRef) continue;
			const apiKey = this.options.credentials.get(provider.credentialRef);
			if (apiKey !== undefined) provider.apiKey = apiKey;
		}
		return resolved;
	}

	private resolveProvider(provider: ProviderConfig): ProviderConfig {
		if (!provider.credentialRef) return { ...provider };
		const apiKey = this.options.credentials.get(provider.credentialRef);
		return { ...provider, ...(apiKey === undefined ? {} : { apiKey }) };
	}

	private ensureLegacyCredentialsMigrated(): Promise<void> {
		if (!this.options.credentials.isAvailable()) return Promise.resolve();
		this.legacyMigration ??= this.migrateLegacyCredentials().catch((error) => {
			this.legacyMigration = undefined;
			throw error;
		});
		return this.legacyMigration;
	}

	private async migrateLegacyCredentials(): Promise<void> {
		const config = await this.options.readConfig();
		const migrated = cloneModelsConfig(config);
		const snapshots = new Map<string, string | undefined>();
		let changed = false;
		const changedProviderIds: string[] = [];
		try {
			for (const [providerId, provider] of Object.entries(migrated.providers)) {
				if (!provider.apiKey || isManagedByMagpie(provider)) continue;
				const externalSource = normalizeExternalApiKeySource(provider.apiKey);
				if (externalSource) {
					if (provider.apiKey !== externalSource || provider.credentialRef !== undefined) changed = true;
					provider.apiKey = externalSource;
					delete provider.credentialRef;
					continue;
				}
				const credentialRef = provider.credentialRef ?? randomUUID();
				snapshots.set(credentialRef, this.options.credentials.get(credentialRef));
				this.options.credentials.set(credentialRef, provider.apiKey);
				provider.credentialRef = credentialRef;
				delete provider.apiKey;
				changed = true;
				changedProviderIds.push(providerId);
			}
			if (!changed) return;
			await this.options.writeConfig(migrated);
		} catch (error) {
			this.restoreCredentials(snapshots);
			throw error;
		}
		await this.options.refreshRegistry();
		this.notifyProviderAccessChanged(changedProviderIds);
	}

	private notifyProviderAccessChanged(providerIds: readonly string[]): void {
		try {
			this.options.onProviderAccessChanged?.(providerIds);
		} catch {
			// Configuration is already committed; an optional wake-up observer cannot roll it back.
		}
	}

	private registerCredentialRef(refs: Map<string, string>, credentialRef: string, providerId: string): void {
		const duplicateOwner = refs.get(credentialRef);
		if (duplicateOwner && duplicateOwner !== providerId) {
			throw new Error("A model credential cannot be shared by multiple providers");
		}
		refs.set(credentialRef, providerId);
	}

	private restoreCredentials(snapshots: ReadonlyMap<string, string | undefined>): void {
		for (const [credentialRef, value] of snapshots) {
			try {
				if (value === undefined) this.options.credentials.remove(credentialRef);
				else this.options.credentials.set(credentialRef, value);
			} catch {
				// Preserve the original persistence error. A later migration can reconcile orphaned encrypted records.
			}
		}
	}

	private runMutation<Result>(mutation: () => Promise<Result>): Promise<Result> {
		const result = this.mutationQueue.then(mutation, mutation);
		this.mutationQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}

/**
 * Magpie 写进来的服务商:密钥必须原样留在文件里。Magpie 以「它写的密钥还在」判断 Tengen 是否仍连接,
 * 挪进钥匙串会让它认为被手改过;关闭时它还要按原值还原。这把密钥只在本机网关上有效。
 */
function isManagedByMagpie(provider: ProviderConfig): boolean {
	return provider.source === "magpie";
}

function sameProviderAccess(left: ProviderConfig | undefined, right: ProviderConfig | undefined): boolean {
	if (!left || !right) return left === right;
	return (
		left.baseUrl === right.baseUrl &&
		left.apiKey === right.apiKey &&
		left.credentialRef === right.credentialRef &&
		left.api === right.api &&
		left.transportPreference === right.transportPreference &&
		left.fineGrainedToolStreaming === right.fineGrainedToolStreaming &&
		left.autoVersionPath === right.autoVersionPath &&
		left.useProxy === right.useProxy &&
		left.disabled === right.disabled &&
		left.authHeader === right.authHeader &&
		sameStringRecord(left.headers, right.headers)
	);
}

function sameStringRecord(
	left: Readonly<Record<string, string>> | undefined,
	right: Readonly<Record<string, string>> | undefined,
): boolean {
	const leftEntries = Object.entries(left ?? {}).sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
	const rightEntries = Object.entries(right ?? {}).sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
	return (
		leftEntries.length === rightEntries.length &&
		leftEntries.every(([key, value], index) => key === rightEntries[index]?.[0] && value === rightEntries[index]?.[1])
	);
}
