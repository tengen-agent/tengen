import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import {
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	type ImageGenerationProtocol,
	isImageGenerationProtocol,
} from "@tengen/runtime-node/image-generation";
import { type DesktopConfigUpdater, updateDesktopConfig } from "../config/desktop-config-store.js";
import type { CredentialVault } from "../credentials/credential-vault.js";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { getAppLogger } from "../logger.js";
import type { ModelSettingsService, ModelsConfig, ProviderConfig } from "../models/model-settings-service.js";
import { modelConfigImageProviderId } from "./model-config-image-provider-bridge.js";

/**
 * 存量「自定义图片服务」（`~/.tengen/desktop-app/custom-image-providers.json` + CredentialVault
 * `image-providers` 命名空间）向统一「模型配置」（`models.json` + `ModelCredentialStore`）的
 * 一次性幂等自动迁移。
 *
 * - 全部落盘（`models.json` + `desktop-config.json` 路由改写）成功后才删除旧文件与旧 Vault 凭据；
 * - 若中途失败（例如安全存储暂不可用），保留旧文件与旧凭据，下次启动自动重试；
 * - API Key 经由 `ModelSettingsService.replaceConfig` 加密写入 `models` 命名空间，绝不落明文或进日志。
 */

const LEGACY_STORE_FILE_NAME = "custom-image-providers.json";
const LEGACY_PROVIDER_ID_PREFIX = "custom-openai:";
const LEGACY_CREDENTIAL_NAMESPACE = "image-providers";
const LEGACY_CREDENTIAL_NAME = "api-key";
const log = getAppLogger("custom-image-providers-migration");

interface LegacyCustomImageProviderEntry {
	readonly id: string;
	readonly name: string;
	readonly protocol: ImageGenerationProtocol;
	readonly baseUrl: string;
	readonly model: string;
	readonly supportsTextToImage: boolean;
	readonly supportsImageToImage: boolean;
}

export interface MigrateLegacyCustomImageProvidersOptions {
	readonly storePath?: string;
	readonly vault?: Pick<CredentialVault, "get" | "remove">;
	readonly modelsService: Pick<ModelSettingsService, "getRendererConfig" | "replaceConfig">;
	readonly updateConfig?: (updater: DesktopConfigUpdater) => Promise<unknown>;
}

export interface MigrateLegacyCustomImageProvidersResult {
	readonly migratedCount: number;
	/** 旧 `custom-openai:<id>` → 新 `model-config:<providerId>` 的映射。 */
	readonly providerIdMap: Readonly<Record<string, string>>;
}

function legacyCredentialRef(id: string) {
	return {
		namespace: LEGACY_CREDENTIAL_NAMESPACE,
		ownerId: id,
		name: LEGACY_CREDENTIAL_NAME,
	};
}

function parseLegacyEntry(value: unknown): LegacyCustomImageProviderEntry | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.id !== "string" ||
		!raw.id.trim() ||
		typeof raw.name !== "string" ||
		typeof raw.baseUrl !== "string" ||
		!raw.baseUrl.trim() ||
		typeof raw.model !== "string" ||
		!raw.model.trim()
	) {
		return undefined;
	}
	return {
		id: raw.id,
		name: raw.name.trim(),
		protocol: isImageGenerationProtocol(raw.protocol) ? raw.protocol : DEFAULT_IMAGE_GENERATION_PROTOCOL,
		baseUrl: raw.baseUrl.trim(),
		model: raw.model.trim(),
		supportsTextToImage: raw.supportsTextToImage === true,
		supportsImageToImage: raw.supportsImageToImage === true,
	};
}

function mapProtocolToModelApi(protocol: ImageGenerationProtocol): string {
	switch (protocol) {
		case "google-gemini":
			return "google-gemini-images";
		case "openai-responses":
			return "openai-responses";
		default:
			return "openai-images";
	}
}

function allocateUniqueProviderId(entry: LegacyCustomImageProviderEntry, taken: ReadonlySet<string>): string {
	// providerId 不能包含 `/`，避免与 `provider/modelId` 语法冲突。
	const sanitizedName = entry.name.replace(/\//g, "-").trim();
	const shortId = entry.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "legacy";
	const base = sanitizedName || `image-${shortId}`;
	if (!taken.has(base)) return base;

	const withShortId = `${base}-${shortId}`;
	if (!taken.has(withShortId)) return withShortId;

	let suffix = 2;
	while (taken.has(`${withShortId}-${suffix}`)) suffix += 1;
	return `${withShortId}-${suffix}`;
}

function readLegacyApiKey(vault: Pick<CredentialVault, "get">, entryId: string): string | undefined {
	try {
		const stored = vault.get(legacyCredentialRef(entryId))?.trim();
		return stored || undefined;
	} catch (error) {
		log.warn("存量自定义图片服务的 API Key 无法解密，将以未配置密钥迁移", {
			id: entryId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

export async function migrateLegacyCustomImageProviders(
	options: MigrateLegacyCustomImageProvidersOptions,
): Promise<MigrateLegacyCustomImageProvidersResult> {
	const storePath = options.storePath ?? join(getTengenHomePath(), "desktop-app", LEGACY_STORE_FILE_NAME);
	if (!existsSync(storePath)) {
		return { migratedCount: 0, providerIdMap: {} };
	}

	let parsed: { providers?: unknown };
	try {
		parsed = JSON.parse(readFileSync(storePath, "utf8")) as { providers?: unknown };
	} catch (error) {
		log.warn("存量自定义图片服务配置文件损坏，跳过自动迁移并保留原文件", {
			error: error instanceof Error ? error.message : String(error),
		});
		return { migratedCount: 0, providerIdMap: {} };
	}

	const entries = Array.isArray(parsed.providers)
		? parsed.providers.flatMap((value) => {
				const entry = parseLegacyEntry(value);
				return entry ? [entry] : [];
			})
		: [];

	if (entries.length === 0) {
		rmSync(storePath, { force: true });
		return { migratedCount: 0, providerIdMap: {} };
	}

	const vault = options.vault ?? getDesktopCredentialVault();
	const currentConfig = await options.modelsService.getRendererConfig();
	const nextProviders: Record<string, ProviderConfig> = { ...currentConfig.providers };
	const takenIds = new Set<string>(Object.keys(nextProviders));
	const providerIdMap: Record<string, string> = {};
	const legacyModelByOldProviderId = new Map<string, string>();

	for (const entry of entries) {
		const targetProviderId = allocateUniqueProviderId(entry, takenIds);
		takenIds.add(targetProviderId);

		const apiKey = readLegacyApiKey(vault, entry.id);
		const supportsTextToImage = entry.supportsTextToImage || !entry.supportsImageToImage;
		const supportsImageToImage = entry.supportsImageToImage;

		nextProviders[targetProviderId] = {
			displayName: entry.name || targetProviderId,
			api: mapProtocolToModelApi(entry.protocol),
			baseUrl: entry.baseUrl,
			...(apiKey ? { apiKey } : {}),
			models: [
				{
					id: entry.model,
					imageGeneration: {
						...(supportsTextToImage ? { textToImage: true } : {}),
						...(supportsImageToImage ? { imageToImage: true } : {}),
						protocol: entry.protocol,
					},
				},
			],
		};

		const oldProviderId = `${LEGACY_PROVIDER_ID_PREFIX}${entry.id}`;
		providerIdMap[oldProviderId] = modelConfigImageProviderId(targetProviderId);
		legacyModelByOldProviderId.set(oldProviderId, entry.model);
	}

	const nextConfig: ModelsConfig = {
		...currentConfig,
		providers: nextProviders,
	};
	await options.modelsService.replaceConfig(nextConfig);

	const updateConfig = options.updateConfig ?? updateDesktopConfig;
	await updateConfig((current) => {
		const imageGeneration = current.imageGeneration;
		if (!imageGeneration) return current;

		const oldTextProvider = imageGeneration.textToImageProviderId;
		const oldEditProvider = imageGeneration.imageToImageProviderId;
		const nextTextProvider = oldTextProvider ? providerIdMap[oldTextProvider] : undefined;
		const nextEditProvider = oldEditProvider ? providerIdMap[oldEditProvider] : undefined;
		if (!nextTextProvider && !nextEditProvider) return current;

		return {
			...current,
			imageGeneration: {
				...imageGeneration,
				...(nextTextProvider
					? {
							textToImageProviderId: nextTextProvider,
							textToImageModelId:
								imageGeneration.textToImageModelId ?? legacyModelByOldProviderId.get(oldTextProvider!),
						}
					: {}),
				...(nextEditProvider
					? {
							imageToImageProviderId: nextEditProvider,
							imageToImageModelId:
								imageGeneration.imageToImageModelId ?? legacyModelByOldProviderId.get(oldEditProvider!),
						}
					: {}),
			},
		};
	});

	rmSync(storePath, { force: true });
	for (const entry of entries) {
		try {
			vault.remove(legacyCredentialRef(entry.id));
		} catch (error) {
			log.warn("清理已迁移自定义图片服务的旧凭据失败", {
				id: entry.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	log.info("已将存量自定义图片服务自动迁移至模型配置", {
		migratedCount: entries.length,
	});
	return { migratedCount: entries.length, providerIdMap };
}
