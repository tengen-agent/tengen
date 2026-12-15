import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, OpenAICompletionsCompat } from "@tengen/ai";
import {
	clearNodeConfigurationValueCache,
	nodeConfigurationValueResolver,
	nodeSyncTextFileSource,
} from "@tengen/runtime-node/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AuthStorage } from "../src/auth/index.js";
import {
	type CodingAgentModelRuntime,
	type CreateCodingAgentModelRuntimeOptions,
	createCodingAgentModelRuntime as createModelRuntime,
	type ModelCredentialStore,
} from "../src/models/index.js";
import { createFileAuthStorage } from "./fixtures/file-auth-storage.js";

const BUILT_IN_MODELS: readonly Model<Api>[] = [
	model("anthropic", "claude-sonnet-4"),
	model("anthropic", "claude-opus-4"),
	model("google", "gemini-2.5-pro", "google-generative-ai"),
	model("openai", "gpt-5.1-codex", "openai-responses"),
	model("openrouter", "anthropic/claude-sonnet-4", "openai-completions"),
	model("openrouter", "anthropic/claude-opus-4", "openai-completions"),
];
const NO_AUTH_PLACEHOLDER = "no-auth-needed-for-local-provider";

function model(provider: string, id: string, api: Api = "anthropic-messages"): Model<Api> {
	return {
		id,
		name: id,
		provider,
		api,
		baseUrl: `https://${provider}.example.com`,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
		contextWindow: 100_000,
		maxTokens: 8_000,
	};
}

function createCodingAgentModelRuntime(
	credentials: ModelCredentialStore,
	options: CreateCodingAgentModelRuntimeOptions,
): CodingAgentModelRuntime {
	return createModelRuntime(credentials, {
		...options,
		configFileSource: options.configFileSource ?? nodeSyncTextFileSource,
		builtInModels: BUILT_IN_MODELS,
		configurationValueResolver: nodeConfigurationValueResolver,
	});
}

function quoteShellArgument(value: string): string {
	if (process.platform === "win32") return `"${value.replaceAll('"', '""')}"`;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function createNodeConfigCommand(
	directory: string,
	name: string,
	source: string,
	args: readonly string[] = [],
): string {
	const scriptPath = join(directory, `${name}.cjs`);
	writeFileSync(scriptPath, source);
	return `!${[process.execPath, scriptPath, ...args].map(quoteShellArgument).join(" ")}`;
}

describe("CodingAgentModelRuntime", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-test-model-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = join(tempDir, "models.json");
		authStorage = createFileAuthStorage(join(tempDir, "auth.json"));
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
		clearNodeConfigurationValueCache();
	});

	/** Create minimal provider config  */
	function providerConfig(
		baseUrl: string,
		models: Array<{ id: string; name?: string }>,
		api: string = "anthropic-messages",
	) {
		return {
			baseUrl,
			apiKey: "TEST_KEY",
			api,
			models: models.map((m) => ({
				id: m.id,
				name: m.name ?? m.id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100000,
				maxTokens: 8000,
			})),
		};
	}

	function writeModelsJson(providers: Record<string, ReturnType<typeof providerConfig>>) {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	function getModelsForProvider(runtime: CodingAgentModelRuntime, provider: string) {
		return runtime.getAll().filter((m) => m.provider === provider);
	}

	/** Create a baseUrl-only override (no custom models) */
	function overrideConfig(baseUrl: string, headers?: Record<string, string>) {
		return { baseUrl, ...(headers && { headers }) };
	}

	/** Write raw providers config (for mixed override/replacement scenarios) */
	function writeRawModelsJson(providers: Record<string, unknown>) {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	test("思考协议以模型的生效 API 为准，支持内置覆盖且隔离非法配置", () => {
		const endpoint = { api: "anthropic-messages", baseUrl: "https://example.test" };
		writeRawModelsJson({
			custom: {
				...endpoint,
				models: [
					{ id: "a", thinkingProtocol: "adaptive" },
					{ id: "b", thinkingProtocol: "standard" },
					{ id: "c", api: "openai-responses", thinkingProtocol: "standard" },
				],
			},
			other: {
				...endpoint,
				api: "openai-responses",
				models: [{ id: "a", api: "anthropic", thinkingProtocol: "standard" }],
			},
			anthropic: { modelOverrides: { "claude-opus-4": { thinkingProtocol: "adaptive" } } },
			invalid: { ...endpoint, models: [{ id: "x", thinkingProtocol: "unknown" }] },
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		expect(runtime.find("custom", "a")?.thinkingProtocol).toBe("adaptive");
		expect(runtime.find("custom", "b")?.thinkingProtocol).toBe("standard");
		expect(runtime.find("custom", "c")).not.toHaveProperty("thinkingProtocol");
		expect(runtime.find("other", "a")).toMatchObject({ api: "anthropic-messages", thinkingProtocol: "standard" });
		expect(runtime.find("anthropic", "claude-opus-4")?.thinkingProtocol).toBe("adaptive");
		expect(runtime.getLoadIssues()).toMatchObject([{ provider: "invalid" }]);
	});

	test("Messages 端点默认按工具增量传输，显式关闭不影响同名模型或覆盖为其他协议的模型", () => {
		const endpoint = {
			api: "anthropic-messages",
			baseUrl: "https://example.test",
			models: [{ id: "shared" }, { id: "other", api: "openai-responses" }],
		};
		writeRawModelsJson({
			first: endpoint,
			second: { ...endpoint, fineGrainedToolStreaming: false },
			legacy: { ...endpoint, api: "anthropic" },
			invalid: { ...endpoint, fineGrainedToolStreaming: "false" },
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		expect(runtime.find("first", "shared")?.fineGrainedToolStreaming).toBe(true);
		expect(runtime.find("second", "shared")?.fineGrainedToolStreaming).toBe(false);
		expect(runtime.find("legacy", "shared")?.fineGrainedToolStreaming).toBe(true);
		expect(runtime.find("first", "other")).not.toHaveProperty("fineGrainedToolStreaming");
		expect(runtime.getLoadIssues()).toMatchObject([{ provider: "invalid" }]);
	});

	test("OpenAI 系与 Gemini 端点按模型生效协议自适应版本段，缺省开启、显式关闭则原样使用", () => {
		const models = [{ id: "chat" }, { id: "claude", api: "anthropic-messages" }];
		writeRawModelsJson({
			auto: { api: "openai-completions", baseUrl: "https://gw.test", models },
			auto_on: { api: "openai-responses", baseUrl: "https://gw.test/", autoVersionPath: true, models },
			raw: { api: "openai-completions", baseUrl: "https://gw.test", autoVersionPath: false, models },
			versioned: { api: "openai-completions", baseUrl: "https://gw.test/api/paas/v4", models },
			gemini: { api: "google-generative-ai", baseUrl: "https://gemini.test", models },
			gemini_raw: {
				api: "google-generative-ai",
				baseUrl: "https://gemini.test/root",
				autoVersionPath: false,
				models,
			},
			openrouter: { baseUrl: "https://proxy.test/openrouter" },
			google: { baseUrl: "https://proxy.test/google", autoVersionPath: false },
			invalid: { api: "openai-completions", baseUrl: "https://gw.test", autoVersionPath: "false", models },
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		expect(runtime.find("auto", "chat")?.baseUrl).toBe("https://gw.test/v1");
		expect(runtime.find("auto_on", "chat")?.baseUrl).toBe("https://gw.test/v1");
		expect(runtime.find("raw", "chat")?.baseUrl).toBe("https://gw.test");
		expect(runtime.find("versioned", "chat")?.baseUrl).toBe("https://gw.test/api/paas/v4");
		expect(runtime.find("gemini", "chat")?.baseUrl).toBe("https://gemini.test/v1beta");
		expect(runtime.find("gemini_raw", "chat")?.baseUrl).toBe("https://gemini.test/root");
		// 模型覆盖为 Messages 后由 Anthropic 客户端自行规范化，不套用端点协议的版本段。
		expect(runtime.find("auto", "claude")?.baseUrl).toBe("https://gw.test");
		// 只覆盖内置服务商 baseUrl 时同样按内置模型协议生效。
		for (const item of getModelsForProvider(runtime, "openrouter")) {
			expect(item.baseUrl).toBe("https://proxy.test/openrouter/v1");
		}
		expect(runtime.find("google", "gemini-2.5-pro")?.baseUrl).toBe("https://proxy.test/google");
		expect(runtime.getLoadIssues()).toMatchObject([{ provider: "invalid" }]);
	});

	test("loads transport preferences per Responses endpoint and refreshes without mutating the active model", () => {
		const endpoint = {
			api: "openai-responses",
			baseUrl: "https://gateway.test/v1",
			models: [{ id: "shared" }, { id: "other", api: "custom-api" }],
		};
		writeRawModelsJson({
			ws: { ...endpoint, transportPreference: "prefer-websocket" },
			sse: { ...endpoint, transportPreference: "sse" },
			openai: { api: endpoint.api, baseUrl: endpoint.baseUrl, transportPreference: "sse" },
			other: {
				...endpoint,
				api: "openai-completions",
				transportPreference: "sse",
				models: [{ id: "override", api: endpoint.api }],
			},
			invalid: { ...endpoint, transportPreference: "websocket" },
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		const current = runtime.find("ws", "shared");
		expect(current?.transportPreference).toBe("prefer-websocket");
		expect(runtime.find("sse", "shared")?.transportPreference).toBe("sse");
		expect(runtime.find("openai", "gpt-5.1-codex")?.transportPreference).toBe("sse");
		expect(runtime.find("ws", "other")).toMatchObject({ api: "custom-api" });
		expect(runtime.find("ws", "other")?.transportPreference).toBeUndefined();
		expect(runtime.find("other", "override")?.transportPreference).toBeUndefined();
		expect(runtime.getLoadIssues()).toMatchObject([{ provider: "invalid" }]);
		writeRawModelsJson({ ws: endpoint });
		runtime.refresh();
		expect(runtime.find("ws", "shared")).not.toHaveProperty("transportPreference");
		expect(current?.transportPreference).toBe("prefer-websocket");
	});

	test("isolates retired Codex endpoints and model overrides, keeping valid Responses models usable", () => {
		const api = "openai-codex-responses";
		writeRawModelsJson({
			legacy: { api, baseUrl: "https://legacy.test", models: [{ id: "old" }] },
			openai: {
				api: "openai-responses",
				baseUrl: "https://gateway.test",
				models: [{ id: "gpt-5.1-codex", api }, { id: "codex-standard" }],
			},
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		expect(runtime.find("legacy", "old")).toBeUndefined();
		expect(runtime.find("openai", "gpt-5.1-codex")).toBeUndefined();
		expect(runtime.find("openai", "codex-standard")?.api).toBe("openai-responses");
		expect(runtime.getLoadIssues()).toMatchObject([{ provider: "legacy" }, { provider: "openai" }]);
		expect(runtime.getError()).toContain("openai-codex-responses");
	});

	test("guards dynamic registrations before accepting model or endpoint transport overrides", () => {
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		const definition: Model<Api> = { ...model("dynamic", "id", "openai-responses"), transportPreference: "sse" };
		const config = {
			baseUrl: definition.baseUrl,
			api: "openai-completions",
			apiKey: "fake-key",
			models: [definition],
		};
		runtime.registerProvider("dynamic", config);
		expect(runtime.find("dynamic", "id")?.transportPreference).toBeUndefined();
		runtime.registerProvider("dynamic", {
			...config,
			api: "openai-responses",
			transportPreference: "prefer-websocket",
		});
		expect(runtime.find("dynamic", "id")?.transportPreference).toBe("prefer-websocket");
		expect(() => runtime.registerProvider("dynamic", { ...config, api: "openai-codex-responses" })).toThrow(
			"removed",
		);
		runtime.refresh();
		expect(runtime.find("dynamic", "id")?.transportPreference).toBe("prefer-websocket");
	});

	test("restores declared image input from a plugin-owned provider", () => {
		writeRawModelsJson({
			"cli-proxy-api.responses": {
				baseUrl: "http://127.0.0.1:12345/v1",
				apiKey: "test-local-key",
				api: "openai-responses",
				models: [{ id: "vision-model", input: ["text", "image"] }],
			},
		});
		const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
		expect(getModelsForProvider(runtime, "cli-proxy-api.responses")[0]?.input).toEqual(["text", "image"]);
	});

	describe("baseUrl override (no custom models)", () => {
		test("overriding baseUrl keeps all built-in models", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			// Should have multiple built-in models, not just one
			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
		});

		test("overriding baseUrl changes URL on all built-in models", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			// All models should have the new baseUrl
			for (const model of anthropicModels) {
				expect(model.baseUrl).toBe("https://my-proxy.example.com/v1");
			}
		});

		test("overriding headers merges with model headers", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1", {
					"X-Custom-Header": "custom-value",
				}),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			for (const model of anthropicModels) {
				expect(model.headers?.["X-Custom-Header"]).toBe("custom-value");
			}
		});

		test("baseUrl-only override does not affect other providers", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const googleModels = getModelsForProvider(registry, "google");

			// Google models should still have their original baseUrl
			expect(googleModels.length).toBeGreaterThan(0);
			expect(googleModels[0].baseUrl).not.toBe("https://my-proxy.example.com/v1");
		});

		test("can mix baseUrl override and models merge", () => {
			writeRawModelsJson({
				// baseUrl-only for anthropic
				anthropic: overrideConfig("https://anthropic-proxy.example.com/v1"),
				// Add custom model for google (merged with built-ins)
				google: providerConfig(
					"https://google-proxy.example.com/v1",
					[{ id: "gemini-custom" }],
					"google-generative-ai",
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			// Anthropic: multiple built-in models with new baseUrl
			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels[0].baseUrl).toBe("https://anthropic-proxy.example.com/v1");

			// Google: built-ins plus custom model
			const googleModels = getModelsForProvider(registry, "google");
			expect(googleModels.length).toBeGreaterThan(1);
			expect(googleModels.some((m) => m.id === "gemini-custom")).toBe(true);
		});

		test("refresh() picks up baseUrl override changes", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://first-proxy.example.com/v1"),
			});
			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://first-proxy.example.com/v1");

			// Update and refresh
			writeRawModelsJson({
				anthropic: overrideConfig("https://second-proxy.example.com/v1"),
			});
			registry.refresh();

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://second-proxy.example.com/v1");
		});
	});

	describe("custom models merge behavior", () => {
		test("keeps an unreported output limit unknown", () => {
			writeRawModelsJson({
				"custom-provider": {
					baseUrl: "https://custom.example.com/v1",
					api: "openai-completions",
					models: [{ id: "future-model" }],
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			expect(registry.find("custom-provider", "future-model")?.maxTokens).toBeUndefined();
		});

		test("custom provider with same name as built-in merges with built-in models", () => {
			writeModelsJson({
				anthropic: providerConfig("https://my-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(true);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
		});

		test("custom model with same id replaces built-in model by id", () => {
			writeModelsJson({
				openrouter: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "anthropic/claude-sonnet-4" }],
					"openai-completions",
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");
			const sonnetModels = models.filter((m) => m.id === "anthropic/claude-sonnet-4");

			expect(sonnetModels).toHaveLength(1);
			expect(sonnetModels[0].baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("custom provider with same name as built-in does not affect other built-in providers", () => {
			writeModelsJson({
				anthropic: providerConfig("https://my-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(getModelsForProvider(registry, "google").length).toBeGreaterThan(0);
			expect(getModelsForProvider(registry, "openai").length).toBeGreaterThan(0);
		});

		test("provider-level baseUrl applies to both built-in and custom models", () => {
			writeModelsJson({
				anthropic: providerConfig("https://merged-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			for (const model of anthropicModels) {
				expect(model.baseUrl).toBe("https://merged-proxy.example.com/v1");
			}
		});

		test("modelOverrides still apply when provider also defines models", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "OPENROUTER_API_KEY",
					api: "openai-completions",
					models: [
						{
							id: "custom/openrouter-model",
							name: "Custom OpenRouter Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Overridden Built-in Sonnet",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");

			expect(models.some((m) => m.id === "custom/openrouter-model")).toBe(true);
			expect(
				models.some((m) => m.id === "anthropic/claude-sonnet-4" && m.name === "Overridden Built-in Sonnet"),
			).toBe(true);
		});

		test("refresh() reloads merged custom models from disk", () => {
			writeModelsJson({
				anthropic: providerConfig("https://first-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			expect(getModelsForProvider(registry, "anthropic").some((m) => m.id === "claude-custom")).toBe(true);

			// Update and refresh
			writeModelsJson({
				anthropic: providerConfig("https://second-proxy.example.com/v1", [{ id: "claude-custom-2" }]),
			});
			registry.refresh();

			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(false);
			expect(anthropicModels.some((m) => m.id === "claude-custom-2")).toBe(true);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
		});

		test("removing custom models from models.json keeps built-in provider models", () => {
			writeModelsJson({
				anthropic: providerConfig("https://proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			expect(getModelsForProvider(registry, "anthropic").some((m) => m.id === "claude-custom")).toBe(true);

			// Remove custom models and refresh
			writeModelsJson({});
			registry.refresh();

			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(false);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
		});
	});

	describe("modelOverrides (per-model customization)", () => {
		test("model override applies to a single built-in model", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Custom Sonnet Name",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");
			expect(sonnet?.name).toBe("Custom Sonnet Name");

			// Other models should be unchanged
			const opus = models.find((m) => m.id === "anthropic/claude-opus-4");
			expect(opus?.name).not.toBe("Custom Sonnet Name");
		});

		test("model override with compat.openRouterRouting", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: {
								openRouterRouting: { only: ["amazon-bedrock"] },
							},
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");
			const compat = sonnet?.compat as OpenAICompletionsCompat | undefined;
			expect(compat?.openRouterRouting).toEqual({ only: ["amazon-bedrock"] });
		});

		test("model override deep merges compat settings", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: {
								openRouterRouting: { order: ["anthropic", "together"] },
							},
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");

			// Should have both the new routing AND preserve other compat settings
			const compat = sonnet?.compat as OpenAICompletionsCompat | undefined;
			expect(compat?.openRouterRouting).toEqual({ order: ["anthropic", "together"] });
		});

		test("multiple model overrides on same provider", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: { openRouterRouting: { only: ["amazon-bedrock"] } },
						},
						"anthropic/claude-opus-4": {
							compat: { openRouterRouting: { only: ["anthropic"] } },
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");
			const opus = models.find((m) => m.id === "anthropic/claude-opus-4");

			const sonnetCompat = sonnet?.compat as OpenAICompletionsCompat | undefined;
			const opusCompat = opus?.compat as OpenAICompletionsCompat | undefined;
			expect(sonnetCompat?.openRouterRouting).toEqual({ only: ["amazon-bedrock"] });
			expect(opusCompat?.openRouterRouting).toEqual({ only: ["anthropic"] });
		});

		test("model override combined with baseUrl override", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Proxied Sonnet",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");

			// Both overrides should apply
			expect(sonnet?.baseUrl).toBe("https://my-proxy.example.com/v1");
			expect(sonnet?.name).toBe("Proxied Sonnet");

			// Other models should have the baseUrl but not the name override
			const opus = models.find((m) => m.id === "anthropic/claude-opus-4");
			expect(opus?.baseUrl).toBe("https://my-proxy.example.com/v1");
			expect(opus?.name).not.toBe("Proxied Sonnet");
		});

		test("model override for non-existent model ID is ignored", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"nonexistent/model-id": {
							name: "This should not appear",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");

			// Should not create a new model
			expect(models.find((m) => m.id === "nonexistent/model-id")).toBeUndefined();
			// Should not crash or show error
			expect(registry.getError()).toBeUndefined();
		});

		test("model override can change cost fields partially", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							cost: { input: 99 },
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");

			// Input cost should be overridden
			expect(sonnet?.cost.input).toBe(99);
			// Other cost fields should be preserved from built-in
			expect(sonnet?.cost.output).toBeGreaterThan(0);
		});

		test("model override can add headers", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							headers: { "X-Custom-Model-Header": "value" },
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find((m) => m.id === "anthropic/claude-sonnet-4");

			expect(sonnet?.headers?.["X-Custom-Model-Header"]).toBe("value");
		});

		test("refresh() picks up model override changes", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "First Name",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			expect(
				getModelsForProvider(registry, "openrouter").find((m) => m.id === "anthropic/claude-sonnet-4")?.name,
			).toBe("First Name");

			// Update and refresh
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Second Name",
						},
					},
				},
			});
			registry.refresh();

			expect(
				getModelsForProvider(registry, "openrouter").find((m) => m.id === "anthropic/claude-sonnet-4")?.name,
			).toBe("Second Name");
		});

		test("removing model override restores built-in values", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Custom Name",
						},
					},
				},
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const customName = getModelsForProvider(registry, "openrouter").find(
				(m) => m.id === "anthropic/claude-sonnet-4",
			)?.name;
			expect(customName).toBe("Custom Name");

			// Remove override and refresh
			writeRawModelsJson({});
			registry.refresh();

			const restoredName = getModelsForProvider(registry, "openrouter").find(
				(m) => m.id === "anthropic/claude-sonnet-4",
			)?.name;
			expect(restoredName).not.toBe("Custom Name");
		});
	});

	describe("API key resolution", () => {
		/** Create provider config with custom apiKey */
		function providerWithApiKey(apiKey: string) {
			return {
				baseUrl: "https://example.com/v1",
				apiKey,
				api: "anthropic-messages",
				models: [
					{
						id: "test-model",
						name: "Test Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100000,
						maxTokens: 8000,
					},
				],
			};
		}

		test("apiKey with ! prefix executes command and uses stdout", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey("!echo test-api-key-from-command"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe("test-api-key-from-command");
		});

		test("apiKey with ! prefix trims whitespace from command output", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(
					createNodeConfigCommand(tempDir, "spaced-key", 'process.stdout.write("  spaced-key  ");'),
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe("spaced-key");
		});

		test("apiKey with ! prefix handles multiline output (uses trimmed result)", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(
					createNodeConfigCommand(tempDir, "multiline-key", 'process.stdout.write("line1\\nline2");'),
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe("line1\nline2");
		});

		test("apiKey with ! prefix falls back to the custom-provider placeholder on command failure", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(
					createNodeConfigCommand(tempDir, "failed-key", "process.exitCode = 1;"),
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe(NO_AUTH_PLACEHOLDER);
		});

		test("apiKey with ! prefix falls back to the custom-provider placeholder for an unknown command", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey("!nonexistent-command-12345"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe(NO_AUTH_PLACEHOLDER);
		});

		test("apiKey with ! prefix falls back to the custom-provider placeholder on empty output", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(
					createNodeConfigCommand(tempDir, "empty-key", "process.stdout.write('');"),
				),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe(NO_AUTH_PLACEHOLDER);
		});

		test("apiKey as environment variable name resolves to env value", async () => {
			const originalEnv = process.env.TEST_API_KEY_12345;
			process.env.TEST_API_KEY_12345 = "env-api-key-value";

			try {
				writeRawModelsJson({
					"custom-provider": providerWithApiKey("TEST_API_KEY_12345"),
				});

				const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
				const apiKey = await registry.getApiKeyForProvider("custom-provider");

				expect(apiKey).toBe("env-api-key-value");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_API_KEY_12345;
				} else {
					process.env.TEST_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("apiKey as literal value is used directly when not an env var", async () => {
			// Make sure this isn't an env var
			delete process.env.literal_api_key_value;

			writeRawModelsJson({
				"custom-provider": providerWithApiKey("literal_api_key_value"),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe("literal_api_key_value");
		});

		test("apiKey command can use shell features like pipes", async () => {
			const producer = createNodeConfigCommand(
				tempDir,
				"pipe-producer",
				'process.stdout.write("hello world");',
			).slice(1);
			const consumer = createNodeConfigCommand(
				tempDir,
				"pipe-consumer",
				"process.stdin.setEncoding('utf8'); let input = ''; process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => process.stdout.write(input.replaceAll(' ', '-')));",
			).slice(1);
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(`!${producer} | ${consumer}`),
			});

			const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			const apiKey = await registry.getApiKeyForProvider("custom-provider");

			expect(apiKey).toBe("hello-world");
		});

		describe("caching", () => {
			test("command is only executed once per process", async () => {
				// Use a command that writes to a file to count invocations
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const command = createCounterCommand(tempDir, counterFile, "increment-counter");
				writeRawModelsJson({
					"custom-provider": providerWithApiKey(command),
				});

				const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

				// Call multiple times
				await registry.getApiKeyForProvider("custom-provider");
				await registry.getApiKeyForProvider("custom-provider");
				await registry.getApiKeyForProvider("custom-provider");

				// Command should have only run once
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("cache persists across registry instances", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const command = createCounterCommand(tempDir, counterFile, "persisted-counter");
				writeRawModelsJson({
					"custom-provider": providerWithApiKey(command),
				});

				// Create multiple registry instances
				const registry1 = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
				await registry1.getApiKeyForProvider("custom-provider");

				const registry2 = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
				await registry2.getApiKeyForProvider("custom-provider");

				// Command should still have only run once
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("clearNodeConfigurationValueCache allows command to run again", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const command = createCounterCommand(tempDir, counterFile, "cleared-counter");
				writeRawModelsJson({
					"custom-provider": providerWithApiKey(command),
				});

				const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
				await registry.getApiKeyForProvider("custom-provider");

				// Clear cache and call again
				clearNodeConfigurationValueCache();
				await registry.getApiKeyForProvider("custom-provider");

				// Command should have run twice
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(2);
			});

			test("different commands are cached separately", async () => {
				writeRawModelsJson({
					"provider-a": providerWithApiKey("!echo key-a"),
					"provider-b": providerWithApiKey("!echo key-b"),
				});

				const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

				const keyA = await registry.getApiKeyForProvider("provider-a");
				const keyB = await registry.getApiKeyForProvider("provider-b");

				expect(keyA).toBe("key-a");
				expect(keyB).toBe("key-b");
			});

			test("failed commands fall back and are cached without retry", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const command = createCounterCommand(tempDir, counterFile, "failed-counter", true);
				writeRawModelsJson({
					"custom-provider": providerWithApiKey(command),
				});

				const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

				// Call multiple times - all should use the custom-provider fallback.
				const key1 = await registry.getApiKeyForProvider("custom-provider");
				const key2 = await registry.getApiKeyForProvider("custom-provider");

				expect(key1).toBe(NO_AUTH_PLACEHOLDER);
				expect(key2).toBe(NO_AUTH_PLACEHOLDER);

				// Command should have only run once despite failures
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("environment variables are not cached (changes are picked up)", async () => {
				const envVarName = "TEST_API_KEY_CACHE_TEST_98765";
				const originalEnv = process.env[envVarName];

				try {
					process.env[envVarName] = "first-value";

					writeRawModelsJson({
						"custom-provider": providerWithApiKey(envVarName),
					});

					const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

					const key1 = await registry.getApiKeyForProvider("custom-provider");
					expect(key1).toBe("first-value");

					// Change env var
					process.env[envVarName] = "second-value";

					const key2 = await registry.getApiKeyForProvider("custom-provider");
					expect(key2).toBe("second-value");
				} finally {
					if (originalEnv === undefined) {
						delete process.env[envVarName];
					} else {
						process.env[envVarName] = originalEnv;
					}
				}
			});

			test("custom endpoint apiKey takes precedence over built-in provider env var and supports env:/$VAR syntax", async () => {
				const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
				const originalCustomEnv = process.env.CUSTOM_CC_GATEWAY_KEY;
				process.env.ANTHROPIC_API_KEY = "host-builtin-anthropic-key";
				process.env.CUSTOM_CC_GATEWAY_KEY = "custom-gateway-secret";

				try {
					writeRawModelsJson({
						anthropic: {
							baseUrl: "https://cc.example.com/v1",
							api: "anthropic-messages",
							apiKey: "env:CUSTOM_CC_GATEWAY_KEY",
							models: [
								{
									id: "claude-sonnet-5-5",
									name: "Claude Sonnet 5.5",
									reasoning: true,
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 200000,
									maxTokens: 16384,
								},
							],
						},
					});

					const registry = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
					expect(await registry.getApiKeyForProvider("anthropic")).toBe("custom-gateway-secret");

					// 若显式引用的自定义环境变量未设置，绝不隐式回落到宿主机 ANTHROPIC_API_KEY。
					delete process.env.CUSTOM_CC_GATEWAY_KEY;
					expect(await registry.getApiKeyForProvider("anthropic")).not.toBe("host-builtin-anthropic-key");
				} finally {
					if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
					else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
					if (originalCustomEnv === undefined) delete process.env.CUSTOM_CC_GATEWAY_KEY;
					else process.env.CUSTOM_CC_GATEWAY_KEY = originalCustomEnv;
				}
			});
		});
	});

	describe("authHeader", () => {
		function authHeaderProvider(apiKey?: string) {
			const { apiKey: _omitted, ...config } = providerConfig("https://gateway.example.com", [{ id: "relay-model" }]);
			return { ...config, ...(apiKey === undefined ? {} : { apiKey }), authHeader: true };
		}

		function authorizationOf(runtime: CodingAgentModelRuntime): string | undefined {
			return getModelsForProvider(runtime, "relay")[0]?.headers?.Authorization;
		}

		test("sends the configured apiKey as a Bearer header", () => {
			writeRawModelsJson({ relay: authHeaderProvider("plain-key") });
			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });
			expect(authorizationOf(runtime)).toBe("Bearer plain-key");
		});

		test("uses the host-injected key when models.json only keeps a credential reference", async () => {
			writeRawModelsJson({ relay: { ...authHeaderProvider(), credentialRef: "vault-ref" } });
			authStorage.setRuntimeApiKey("relay", "vault-key");
			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(authorizationOf(runtime)).toBe("Bearer vault-key");
			expect(await runtime.getApiKeyForProvider("relay")).toBe("vault-key");
		});

		test("picks up a rotated host-injected key on refresh", () => {
			writeRawModelsJson({ relay: authHeaderProvider() });
			authStorage.setRuntimeApiKey("relay", "old-key");
			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			authStorage.setRuntimeApiKey("relay", "new-key");
			runtime.refresh();
			expect(authorizationOf(runtime)).toBe("Bearer new-key");

			authStorage.removeRuntimeApiKey("relay");
			runtime.refresh();
			expect(authorizationOf(runtime)).toBeUndefined();
		});
	});

	describe("per-provider validation isolation and structured issues", () => {
		test("keeps valid providers available when another provider fails schema validation", () => {
			writeRawModelsJson({
				broken: {
					baseUrl: "https://broken.example.com/v1",
					api: "openai-completions",
					models: [{ id: "bad-ctx", contextWindow: "1048576" }],
				},
				healthy: {
					baseUrl: "https://healthy.example.com/v1",
					api: "openai-completions",
					models: [{ id: "good-model", contextWindow: 1048576 }],
				},
			});

			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(runtime.getAvailable().map((m) => `${m.provider}/${m.id}`)).toContain("healthy/good-model");
			expect(runtime.find("broken", "bad-ctx")).toBeUndefined();
			expect(runtime.getError()).toContain("broken");
			expect(runtime.getLoadIssues()).toEqual([
				expect.objectContaining({
					scope: "provider",
					provider: "broken",
					filePath: modelsJsonPath,
				}),
			]);
		});

		test("skips a provider with an empty reasoning level without dropping other valid providers", () => {
			writeRawModelsJson({
				"bad-reasoning": {
					baseUrl: "https://bad.example.com/v1",
					api: "openai-completions",
					models: [{ id: "deepseek-v4.1-flash-1017", reasoning: true, reasoningLevels: ["max", ""] }],
				},
				healthy: {
					baseUrl: "https://healthy.example.com/v1",
					api: "openai-completions",
					models: [{ id: "good-model" }],
				},
			});

			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(runtime.getAvailable().map((m) => `${m.provider}/${m.id}`)).toContain("healthy/good-model");
			expect(runtime.getLoadIssues()).toEqual([
				expect.objectContaining({
					scope: "provider",
					provider: "bad-reasoning",
				}),
			]);
		});

		test("ignores schema errors on explicitly disabled providers without reporting noise or breaking valid ones", () => {
			writeRawModelsJson({
				"old-disabled": {
					disabled: true,
					baseUrl: "https://old.example.com/v1",
					api: "openai-completions",
					models: [{ id: "legacy", contextWindow: "bad-number" }],
				},
				healthy: {
					baseUrl: "https://healthy.example.com/v1",
					api: "openai-completions",
					models: [{ id: "good-model" }],
				},
			});

			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(runtime.getAvailable().map((m) => `${m.provider}/${m.id}`)).toContain("healthy/good-model");
			expect(runtime.getError()).toBeUndefined();
			expect(runtime.getLoadIssues()).toEqual([]);
		});

		test("reports a provider-level issue when api is missing at both provider and model levels", () => {
			writeRawModelsJson({
				"no-api": {
					baseUrl: "https://no-api.example.com/v1",
					models: [{ id: "m1" }],
				},
			});

			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(runtime.getAvailable()).toEqual([]);
			expect(runtime.getLoadIssues()).toEqual([
				expect.objectContaining({
					scope: "provider",
					provider: "no-api",
				}),
			]);
			expect(runtime.getLoadIssues()[0]?.message).toContain('no "api" specified');
		});

		test("reports a file-level issue when models.json has invalid JSON syntax", () => {
			writeFileSync(modelsJsonPath, '{"apiKey": secret-marker}');

			const runtime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath });

			expect(runtime.getAvailable()).toEqual([]);
			expect(runtime.getError()).toContain("Failed to parse models.json");
			expect(JSON.stringify(runtime.getLoadIssues())).not.toContain("secret");
			expect(runtime.getLoadIssues()).toEqual([
				expect.objectContaining({
					scope: "file",
					filePath: modelsJsonPath,
				}),
			]);
		});
	});
});

function createCounterCommand(directory: string, counterFile: string, name: string, fail = false): string {
	return createNodeConfigCommand(
		directory,
		name,
		[
			'const { readFileSync, writeFileSync } = require("node:fs");',
			"const counterFile = process.argv[2];",
			'const count = Number.parseInt(readFileSync(counterFile, "utf8"), 10);',
			'writeFileSync(counterFile, String(count + 1), "utf8");',
			fail ? "process.exitCode = 1;" : 'process.stdout.write("key-value");',
		].join("\n"),
		[counterFile],
	);
}
