import { DOMAIN_MODEL_CAPABILITIES } from "@tengen-agent/capability-sdk";
import { describe, expect, it, vi } from "vitest";
import type { ModelCredentialStore } from "./model-credential-store.js";
import { ModelSettingsService, type ModelsConfig } from "./model-settings-service.js";

function createConfig(): ModelsConfig {
	return {
		defaultModel: "openai/gpt-5",
		providers: {
			openai: {
				displayName: "OpenAI",
				credentialRef: "openai-credential",
				headers: { Authorization: "Bearer secret", "X-Region": "us" },
				models: [{ id: "gpt-5", reasoning: true }],
			},
		},
	};
}

function createCredentialStore(initial: Record<string, string> = {}): ModelCredentialStore & {
	values: Map<string, string>;
} {
	const values = new Map(Object.entries(initial));
	return {
		values,
		isAvailable: () => true,
		has: (credentialRef) => values.has(credentialRef),
		get: (credentialRef) => values.get(credentialRef),
		set: (credentialRef, value) => {
			values.set(credentialRef, value);
		},
		remove: (credentialRef) => {
			values.delete(credentialRef);
		},
	};
}

describe("ModelSettingsService", () => {
	it("round trips preferences through the vault and supports partial updates, reset and API changes", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const changed: string[] = [];
		const onProviderAccessChanged = (providers: readonly string[]) => changed.push(...providers);
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			credentials,
			refreshRegistry: async () => {},
			onProviderAccessChanged,
		});
		await service.upsertProvider("openai", { api: "openai-responses" });
		changed.length = 0;
		const draft = await service.getRendererConfig();
		draft.providers.openai!.transportPreference = "prefer-websocket";
		await service.replaceConfig(draft);
		expect(changed).toEqual(["openai"]);
		expect((await service.upsertProvider("openai", { displayName: "test" })).transportPreference).toBe(
			"prefer-websocket",
		);
		expect((await service.getSanitizedConfig()).providers.openai?.transportPreference).toBe("prefer-websocket");
		await service.upsertProvider("openai", { transportPreference: null });
		expect(config.providers.openai).not.toHaveProperty("transportPreference");
		await service.upsertProvider("openai", { transportPreference: "sse" });
		await service.upsertProvider("openai", { api: "anthropic-messages", fineGrainedToolStreaming: false });
		expect(config.providers.openai).not.toHaveProperty("transportPreference");
		expect((await service.getRendererConfig()).providers.openai?.fineGrainedToolStreaming).toBe(false);
		expect((await service.getSanitizedProvider("openai")).fineGrainedToolStreaming).toBe(false);
		await service.upsertProvider("openai", { fineGrainedToolStreaming: null });
		expect(config.providers.openai).not.toHaveProperty("fineGrainedToolStreaming");
		await service.upsertProvider("openai", { fineGrainedToolStreaming: true });
		await service.upsertProvider("openai", { api: "openai-responses" });
		expect(config.providers.openai).not.toHaveProperty("fineGrainedToolStreaming");
		expect(await service.getProviderApiKey("openai")).toBe("secret");
	});

	it("端点版本段自适应偏好可写入、恢复默认，切换到不适用的协议时清除", async () => {
		let config = createConfig();
		const changed: string[] = [];
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			credentials: createCredentialStore({ "openai-credential": "secret" }),
			refreshRegistry: async () => {},
			onProviderAccessChanged: (providers) => changed.push(...providers),
		});
		// 未声明端点协议时保留：模型级协议仍可能需要它。
		await service.upsertProvider("openai", { autoVersionPath: false });
		expect(config.providers.openai?.autoVersionPath).toBe(false);
		await service.upsertProvider("openai", { api: "openai-completions" });
		expect(changed).toContain("openai");
		expect((await service.getRendererConfig()).providers.openai?.autoVersionPath).toBe(false);
		expect((await service.getSanitizedProvider("openai")).autoVersionPath).toBe(false);

		changed.length = 0;
		await service.upsertProvider("openai", { autoVersionPath: true });
		expect(changed).toEqual(["openai"]);
		await service.upsertProvider("openai", { autoVersionPath: null });
		expect(config.providers.openai).not.toHaveProperty("autoVersionPath");

		await service.upsertProvider("openai", { api: "google-generative-ai", autoVersionPath: false });
		expect(config.providers.openai?.autoVersionPath).toBe(false);
		await service.upsertProvider("openai", { api: "anthropic-messages" });
		expect(config.providers.openai).not.toHaveProperty("autoVersionPath");

		const draft = await service.getRendererConfig();
		(draft.providers.openai as Record<string, unknown>).autoVersionPath = "false";
		await expect(service.replaceConfig(draft)).rejects.toThrow("Invalid endpoint version path preference");
	});

	it("keeps retired endpoints editable without forwarding OAuth credentials", async () => {
		let config = createConfig();
		config.providers.openai!.api = "openai-codex-responses";
		const credentials = createCredentialStore({ "openai-credential": "legacy" });
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			credentials,
			refreshRegistry: async () => {},
		});
		expect((await service.list()).providers).toEqual([]);
		const draft = await service.getRendererConfig();
		draft.providers.openai!.api = "openai-responses";
		await expect(service.replaceConfig(draft)).rejects.toThrow("Reconfigure credentials");
		expect(credentials.values.get("openai-credential")).toBe("legacy");
		draft.providers.openai = { api: "openai-responses", apiKey: "new-key" };
		await service.replaceConfig(draft);
		expect(await service.getProviderApiKey("openai")).toBe("new-key");
	});

	it("只保存 Messages 模型的手动思考协议，切换端点后保留模型级 API 覆盖", async () => {
		let config: ModelsConfig = { providers: {} };
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials: createCredentialStore(),
		});
		const models = [
			{ id: "a", thinkingProtocol: "standard" },
			{ id: "b", api: "anthropic-messages", thinkingProtocol: "adaptive" },
			{ id: "c", thinkingProtocol: "auto" },
		] as const;
		await service.upsertProvider("test", { api: "anthropic-messages", models: [...models] });
		expect((await service.getSanitizedProvider("test")).models).toEqual([models[0], models[1], { id: "c" }]);
		await service.upsertProvider("test", { api: "openai-responses" });
		expect((await service.getRendererConfig()).providers.test?.models).toEqual([{ id: "a" }, models[1], { id: "c" }]);
	});

	it("persists plugin reasoning and chat input choices through capability parsing and model read-back", async () => {
		let config: ModelsConfig = { providers: {} };
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials: createCredentialStore(),
		});
		const models = ["gpt-5.6-sol", "gpt-6-astra"].map((id) => ({
			id,
			reasoning: true,
			reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
			defaultReasoningLevel: "medium",
			input: ["text", "image"],
		}));
		const input = DOMAIN_MODEL_CAPABILITIES.REPLACE_OWNED_PROVIDERS.parseInput({
			owner: "cli-proxy-api",
			providers: { responses: { api: "openai-responses", models } },
		});
		await service.replaceOwnedProviders(input.owner, input.providers);
		expect(config.providers["cli-proxy-api.responses"]?.models).toEqual(models);
		const snapshot = DOMAIN_MODEL_CAPABILITIES.GET_PROVIDER.parseOutput(
			await service.getSanitizedProvider("cli-proxy-api.responses"),
		);
		expect(snapshot.models).toEqual(models);
		const restored = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials: createCredentialStore(),
		});
		expect((await restored.getRendererConfig()).providers["cli-proxy-api.responses"]?.models).toEqual(models);
	});

	it("returns masked renderer config and sanitized capability data", async () => {
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const service = new ModelSettingsService({
			readConfig: async () => createConfig(),
			writeConfig: vi.fn(),
			refreshRegistry: vi.fn(),
			credentials,
		});

		await expect(service.getRendererConfig()).resolves.toMatchObject({
			providers: { openai: { apiKey: "***", credentialRef: "openai-credential" } },
		});
		await expect(service.getSanitizedConfig()).resolves.toEqual({
			defaultModel: "openai/gpt-5",
			providers: {
				openai: {
					displayName: "OpenAI",
					apiKey: "***",
					headers: { Authorization: "***", "X-Region": "us" },
					models: [{ id: "gpt-5", reasoning: true }],
				},
			},
		});
		await expect(service.getProviderApiKey("openai")).resolves.toBe("secret");
		await expect(service.getProviderApiKey("missing")).resolves.toBeUndefined();
	});

	it("keeps an encrypted key when renderer sends the mask", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const writeConfig = vi.fn<(next: ModelsConfig) => Promise<void>>(async (next) => {
			config = next;
		});
		const refreshRegistry = vi.fn<() => Promise<void>>(async () => {});
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig,
			refreshRegistry,
			credentials,
		});

		const renderer = await service.getRendererConfig();
		renderer.providers.openai = {
			...renderer.providers.openai,
			displayName: "OpenAI Updated",
		};
		await service.replaceConfig(renderer);

		expect(config.providers.openai).toMatchObject({
			displayName: "OpenAI Updated",
			credentialRef: "openai-credential",
		});
		expect(config.providers.openai?.apiKey).toBeUndefined();
		expect(credentials.values.get("openai-credential")).toBe("secret");
		expect(refreshRegistry).toHaveBeenCalledOnce();
	});

	it("keeps an encrypted key when a capability updates provider metadata", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const onProviderAccessChanged = vi.fn();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
			onProviderAccessChanged,
		});

		await expect(
			service.upsertProvider("openai", {
				displayName: "OpenAI Updated",
				models: [{ id: "gpt-5.1", reasoning: true }],
			}),
		).resolves.toMatchObject({
			displayName: "OpenAI Updated",
			apiKey: "***",
			models: [{ id: "gpt-5.1", reasoning: true }],
		});
		expect(config.providers.openai?.credentialRef).toBe("openai-credential");
		expect(config.providers.openai?.apiKey).toBeUndefined();
		expect(credentials.values.get("openai-credential")).toBe("secret");
		expect(onProviderAccessChanged).not.toHaveBeenCalled();
	});

	it("atomically replaces only one plugin namespace and clears its default", async () => {
		let config: ModelsConfig = {
			defaultModel: "cli-proxy-api.google/gemini-test",
			providers: {
				"cli-proxy-api.google": { api: "google-generative-ai", models: [{ id: "old" }] },
				"cli-proxy-api.anthropic": { api: "anthropic-messages", models: [{ id: "stale" }] },
				openai: { api: "openai-responses", models: [{ id: "gpt-5" }] },
			},
		};
		const writeConfig = vi.fn<(next: ModelsConfig) => Promise<void>>(async (next) => {
			config = next;
		});
		const refreshRegistry = vi.fn<() => Promise<void>>(async () => {});
		const onConfigChanged = vi.fn();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig,
			refreshRegistry,
			credentials: createCredentialStore(),
			onConfigChanged,
		});

		await service.replaceOwnedProviders("cli-proxy-api", {
			google: { api: "google-generative-ai", models: [{ id: "new" }] },
		});

		expect(config).toEqual({
			providers: {
				"cli-proxy-api.google": { api: "google-generative-ai", models: [{ id: "new" }] },
				openai: { api: "openai-responses", models: [{ id: "gpt-5" }] },
			},
		});
		expect(writeConfig).toHaveBeenCalledOnce();
		expect(refreshRegistry).toHaveBeenCalledOnce();
		expect(onConfigChanged).toHaveBeenCalledWith(expect.arrayContaining(["cli-proxy-api.google", "openai"]));
	});

	it("keeps the plugin-owned default model when the replacement still publishes it", async () => {
		let config: ModelsConfig = {
			defaultModel: "cli-proxy-api.google/gemini-test",
			providers: {
				"cli-proxy-api.google": { api: "google-generative-ai", models: [{ id: "gemini-test" }] },
			},
		};
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials: createCredentialStore(),
		});

		await service.replaceOwnedProviders("cli-proxy-api", {
			google: { api: "google-generative-ai", models: [{ id: "gemini-test" }, { id: "gemini-new" }] },
		});

		expect(config.defaultModel).toBe("cli-proxy-api.google/gemini-test");
	});

	it("reads back one plugin namespace by local id with credentials redacted", async () => {
		const config: ModelsConfig = {
			providers: {
				"cli-proxy-api.google": {
					api: "google-generative-ai",
					apiKey: "gateway-secret",
					headers: { Authorization: "Bearer gateway-secret" },
					models: [{ id: "gemini-test" }],
				},
				"other-plugin.google": { api: "google-generative-ai", models: [{ id: "not-mine" }] },
				openai: { api: "openai-responses", models: [{ id: "gpt-5" }] },
			},
		};
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: vi.fn(),
			refreshRegistry: vi.fn(),
			credentials: createCredentialStore(),
		});

		await expect(service.listOwnedProviders("cli-proxy-api")).resolves.toEqual({
			google: {
				api: "google-generative-ai",
				apiKey: "***",
				headers: { Authorization: "***" },
				models: [{ id: "gemini-test" }],
			},
		});
	});

	it("replaces and clears an encrypted key without writing plaintext", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const onProviderAccessChanged = vi.fn();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
			onProviderAccessChanged,
		});

		const replacement = await service.getRendererConfig();
		replacement.providers.openai.apiKey = "replacement-secret";
		await service.replaceConfig(replacement);

		expect(config.providers.openai?.apiKey).toBeUndefined();
		expect(credentials.values.get("openai-credential")).toBe("replacement-secret");

		const cleared = await service.getRendererConfig();
		delete cleared.providers.openai.apiKey;
		await service.replaceConfig(cleared);

		expect(config.providers.openai?.credentialRef).toBeUndefined();
		expect(credentials.values.has("openai-credential")).toBe(false);
		expect(onProviderAccessChanged).toHaveBeenNthCalledWith(1, ["openai"]);
		expect(onProviderAccessChanged).toHaveBeenNthCalledWith(2, ["openai"]);
	});

	it("keeps an encrypted key when its provider is renamed", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
		});

		const renderer = await service.getRendererConfig();
		renderer.providers.customOpenai = renderer.providers.openai;
		delete renderer.providers.openai;
		await service.replaceConfig(renderer);

		expect(config.providers.customOpenai).toMatchObject({ credentialRef: "openai-credential" });
		expect(credentials.values.get("openai-credential")).toBe("secret");
	});

	it("moves a legacy literal key into the credential store before removing plaintext", async () => {
		let config: ModelsConfig = {
			providers: { openai: { apiKey: "sk-legacy", models: [{ id: "gpt-5" }] } },
		};
		const credentials = createCredentialStore();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
		});

		const renderer = await service.getRendererConfig();
		const credentialRef = config.providers.openai?.credentialRef;

		expect(credentialRef).toBeTypeOf("string");
		expect(config.providers.openai?.apiKey).toBeUndefined();
		expect(credentials.values.get(credentialRef as string)).toBe("sk-legacy");
		expect(renderer.providers.openai?.apiKey).toBe("***");
		await expect(service.getConfig()).resolves.toMatchObject({
			providers: { openai: { apiKey: "sk-legacy" } },
		});
	});

	it("clears the encrypted credential with a removed provider", async () => {
		let config = createConfig();
		const credentials = createCredentialStore({ "openai-credential": "secret" });
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
		});

		await service.removeProvider("openai");

		expect(config).toEqual({ providers: {} });
		expect(credentials.values.has("openai-credential")).toBe(false);
	});

	it("treats removing an absent provider as an idempotent no-op", async () => {
		const config: ModelsConfig = { providers: {} };
		const writeConfig = vi.fn<(next: ModelsConfig) => Promise<void>>(async () => {});
		const refreshRegistry = vi.fn<() => Promise<void>>(async () => {});
		const credentials = createCredentialStore();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig,
			refreshRegistry,
			credentials,
		});

		await expect(service.removeProvider("cli-proxy-api.google")).resolves.toBeUndefined();

		expect(writeConfig).not.toHaveBeenCalled();
		expect(refreshRegistry).not.toHaveBeenCalled();
		expect(credentials.values).toEqual(new Map());
	});
});

describe("ModelSettingsService.reloadAfterExternalChange", () => {
	it("外部改动后让运行时重读，并只通知改动了的服务商，不写盘", async () => {
		const events: string[] = [];
		const writes: ModelsConfig[] = [];
		const service = new ModelSettingsService({
			readConfig: async () => ({ providers: {} }),
			writeConfig: async (next) => {
				writes.push(next);
			},
			refreshRegistry: async () => {
				events.push("registry refreshed");
			},
			credentials: createCredentialStore(),
			onConfigChanged: (ids) => events.push(`config changed: ${ids.join(",")}`),
			onProviderAccessChanged: (ids) => events.push(`access changed: ${ids.join(",")}`),
		});
		await service.reloadAfterExternalChange(["magpie"]);
		expect(events).toEqual(["registry refreshed", "access changed: magpie", "config changed: magpie"]);
		expect(writes).toEqual([]);
	});
});

describe("Magpie 写入的服务商", () => {
	function setup(initial: ModelsConfig) {
		let config = initial;
		const credentials = createCredentialStore();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
		});
		return { service, credentials, current: () => config };
	}

	const magpie = {
		source: "magpie" as const,
		baseUrl: "http://127.0.0.1:3425/v1",
		apiKey: "mk-tengen",
		models: [{ id: "codex/gpt-6.1-sol" }],
	};

	it("启动迁移不把 Magpie 的密钥挪进钥匙串,其它明文密钥照常迁移", async () => {
		const { service, credentials, current } = setup({
			providers: { magpie: { ...magpie }, kimi: { apiKey: "sk-kimi" } },
		});
		await service.getConfig();
		expect(current().providers.magpie).toMatchObject({ apiKey: "mk-tengen" });
		expect(current().providers.magpie?.credentialRef).toBeUndefined();
		expect(current().providers.kimi?.apiKey).toBeUndefined();
		expect([...credentials.values.values()]).toEqual(["sk-kimi"]);
	});

	it("Tengen 其它保存(如改默认模型、设置页整份写回)也保留 Magpie 的明文密钥", async () => {
		const { service, current } = setup({ providers: { magpie: { ...magpie } } });
		await service.setDefault("magpie/codex/gpt-6.1-sol");
		expect(current().providers.magpie?.apiKey).toBe("mk-tengen");

		const rendererView = await service.getRendererConfig();
		expect(rendererView.providers.magpie?.apiKey).toBe("***");
		await service.replaceConfig(rendererView);
		expect(current().providers.magpie).toMatchObject({ apiKey: "mk-tengen", source: "magpie" });
		expect(current().providers.magpie?.credentialRef).toBeUndefined();
	});
});

describe("自定义端点环境变量形式 API Key", () => {
	it.each([
		["MY_CUSTOM_API_KEY", "MY_CUSTOM_API_KEY"],
		["env:MY_CUSTOM_API_KEY", "env:MY_CUSTOM_API_KEY"],
		["$MY_CUSTOM_API_KEY", "env:MY_CUSTOM_API_KEY"],
		[`\${MY_CUSTOM_API_KEY}`, "env:MY_CUSTOM_API_KEY"],
	] as const)("输入 %s 识别为外部环境变量引用并保存为 %s，不写入加密钥匙串", async (input, expected) => {
		let config: ModelsConfig = { providers: {} };
		const credentials = createCredentialStore();
		const service = new ModelSettingsService({
			readConfig: async () => config,
			writeConfig: async (next) => {
				config = next;
			},
			refreshRegistry: async () => {},
			credentials,
		});

		await service.replaceConfig({
			providers: {
				cc: {
					api: "anthropic-messages",
					baseUrl: "https://cc.example.com/v1",
					apiKey: input,
					models: [{ id: "claude-sonnet-5-5" }],
				},
			},
		});

		expect(config.providers.cc?.apiKey).toBe(expected);
		expect(config.providers.cc?.credentialRef).toBeUndefined();
		expect(credentials.values.size).toBe(0);
		expect((await service.getRendererConfig()).providers.cc?.apiKey).toBe(expected);
	});
});

describe("ModelSettingsService.list 纯生图端点过滤", () => {
	it("过滤 openai-images 和 google-gemini-images 纯生图端点与模型，保留对话与混合端点下的对话模型", async () => {
		const service = new ModelSettingsService({
			readConfig: async () => ({
				providers: {
					oaiImg: {
						api: "openai-images",
						baseUrl: "https://images.example.com/v1",
						models: [{ id: "gpt-image-1.5", imageGeneration: { textToImage: true } }],
					},
					gemImg: {
						api: "google-gemini-images",
						baseUrl: "https://generativelanguage.googleapis.com/v1beta",
						models: [{ id: "gemini-2.5-flash-image", imageGeneration: { textToImage: true } }],
					},
					mixed: {
						api: "openai-completions",
						baseUrl: "https://relay.example.com/v1",
						models: [
							{ id: "gpt-5" },
							{ id: "gpt-image-2", api: "openai-images", imageGeneration: { textToImage: true } },
						],
					},
				},
			}),
			writeConfig: async () => {},
			refreshRegistry: async () => {},
			credentials: createCredentialStore(),
		});

		const result = await service.list();
		expect(result.providers.map((provider) => provider.id)).toEqual(["mixed"]);
		expect(result.providers[0]?.models.map((model) => model.id)).toEqual(["gpt-5"]);
	});
});
