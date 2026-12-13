import type { ModelsConfigData } from "@preload/api";
import { modelCatalog } from "@shared/store/model-catalog";
import { localModelsConfigAtom } from "@shared/store/model-catalog-atoms";
import { useAtomValue } from "jotai";
import { useCallback, useEffect, useMemo } from "react";
import { isImageOnlyModelApi } from "../../../../shared/image-generation-models";

export interface ModelOption {
	provider: string;
	modelId: string;
	displayName: string;
	/** "provider/modelId" */
	key: string;
	/** Whether this model comes from the remote server */
	remote?: boolean;
	/** Tags from server config */
	tags?: string[];
	/** Whether this model supports image input */
	supportsImage?: boolean;
	/** 输入模态（text / image / …），模型详情里展示 */
	inputModalities?: string[];
	/** 上下文窗口（tokens） */
	contextWindow?: number;
	/** 最大输出（tokens） */
	maxTokens?: number;
	/** API type ("openai-completions" / "openai-responses" / ...), for reasoning preset fallback */
	api?: string;
	/** Whether the model is reasoning-capable */
	reasoning?: boolean;
	/** Configured reasoning levels; empty/undefined falls back to the api-type preset */
	reasoningLevels?: string[];
	/** Default reasoning level when the user has not chosen one */
	defaultReasoningLevel?: string;
	/** Per-model billing multipliers relative to the credit base (undefined for local BYOK) */
	multiplier?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

function flattenModels(config: ModelsConfigData): ModelOption[] {
	const result: ModelOption[] = [];
	for (const [provider, providerConfig] of Object.entries(config.providers)) {
		// 用户停用的服务商：保留配置与密钥，但不再出现在任何模型选择里。
		if (!providerConfig || providerConfig.disabled || !Array.isArray(providerConfig.models)) continue;
		for (const model of providerConfig.models) {
			if (!model || typeof model.id !== "string") continue;
			const effectiveApi = model.api ?? providerConfig.api;
			// 纯生图端点/模型只在「Agent 配置 → 图片」中选用，不污染对话模型选择器。
			if (isImageOnlyModelApi(effectiveApi)) continue;
			const raw = model as Record<string, unknown>;
			result.push({
				provider,
				modelId: model.id,
				displayName: model.name || model.id,
				key: `${provider}/${model.id}`,
				tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : undefined,
				supportsImage: model.input?.includes("image") ?? false,
				inputModalities: model.input?.length ? [...model.input] : undefined,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				api: effectiveApi,
				reasoning: model.reasoning,
				reasoningLevels: model.reasoningLevels,
				defaultReasoningLevel: model.defaultReasoningLevel,
				multiplier: (raw.multiplier as ModelOption["multiplier"]) ?? undefined,
			});
		}
	}
	return result;
}

export interface UseModelOptionsResult {
	/** Local configured model options */
	options: ModelOption[];
	/** Options grouped by provider, in insertion order */
	grouped: Map<string, ModelOption[]>;
	/** Configured default model key, if any */
	defaultKey: string | undefined;
	/** Resolve a provider's icon symbol */
	iconFor: (provider: string) => string | undefined;
	/** Resolve a provider's display label for group headers */
	labelFor: (provider: string) => string;
}

/**
 * Shared loader for the model picker: reads local models.json and exposes
 * grouping + provider label/icon helpers. Used by every model selector so the
 * option list and provider metadata stay consistent across the app.
 *
 * 数据来自 modelCatalog 的共享 atom：设置页保存本地 provider 或外部修改文件后
 * 会立刻反映到所有已挂载的选择器上，无需重启应用。
 */
export function useModelOptions(): UseModelOptionsResult {
	const config = useAtomValue(localModelsConfigAtom);

	// 挂载即校验一次；TTL 内命中缓存不会真的打接口，所以多个选择器同时挂载也只有一次请求。
	useEffect(() => {
		void modelCatalog.revalidate();
	}, []);

	const options = useMemo(() => (config ? flattenModels(config) : []), [config]);

	const grouped = useMemo(() => {
		const groups = new Map<string, ModelOption[]>();
		for (const m of options) {
			const list = groups.get(m.provider) ?? [];
			list.push(m);
			groups.set(m.provider, list);
		}
		return groups;
	}, [options]);

	const iconFor = useCallback(
		(provider: string): string | undefined => {
			const local = config?.providers[provider] as { icon?: string } | undefined;
			return local?.icon;
		},
		[config],
	);

	const labelFor = useCallback(
		(provider: string): string => {
			const local = config?.providers[provider] as { displayName?: string } | undefined;
			if (local?.displayName) return local.displayName;
			return provider;
		},
		[config],
	);

	// 默认模型属于被停用的服务商或纯生图端点时视为没有默认，避免选择器自动选中不可用于对话的模型。
	const defaultModel = config?.defaultModel;
	const defaultKey = useMemo(() => {
		if (!defaultModel) return undefined;
		const slash = defaultModel.indexOf("/");
		const providerId = slash > 0 ? defaultModel.slice(0, slash) : defaultModel;
		const modelId = slash > 0 ? defaultModel.slice(slash + 1) : undefined;
		const provider = config?.providers[providerId];
		if (!provider) return defaultModel;
		if (provider.disabled) return undefined;
		const matchedModel = modelId ? provider.models?.find((item) => item.id === modelId) : undefined;
		if (isImageOnlyModelApi(matchedModel?.api ?? provider.api)) return undefined;
		return defaultModel;
	}, [config?.providers, defaultModel]);

	return { options, grouped, defaultKey, iconFor, labelFor };
}
